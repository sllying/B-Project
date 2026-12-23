import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  slackChannelCommandSchema, type SlackChannelBinding, type SlackChannelBoard, type SlackChannelCommand, type SlackChannelResult,
} from "@paperclipai/shared";
import {
  canCheckReceipt, canResumeGrant, canSubmit, channelSession, codeMatches, grantDraft, groupBindings, issuedCode,
  watchChannelPage,
} from "../components/coordination/slack-channel";
import { ApiError, requestResponse } from "./client";
import { slackChannelApi } from "./slackChannel";

vi.mock("./client", () => ({
  requestResponse: vi.fn(),
  ApiError: class extends Error {
    constructor(message: string, public readonly status: number) { super(message); }
  },
}));
vi.mock("./response", () => ({ readApiJson: (response: Response) => response.json() }));

const now = Date.now();
const at = (offset: number) => new Date(now + offset).toISOString();
const viewer = { companyId: crypto.randomUUID(), userId: crypto.randomUUID(), viewerRevision: "a".repeat(64), roles: [] };
const installationRevision = "b".repeat(64);
const groupId = crypto.randomUUID();
const binding: SlackChannelBinding = {
  id: crypto.randomUUID(), groupId, userId: viewer.userId, version: 2, mine: true, userHint: "***1234",
  status: "pending", expiresAt: at(600_000), nonceExpiresAt: at(300_000), lastReceivedAt: null, receipt: null,
};
const board: SlackChannelBoard = {
  companyId: viewer.companyId, userId: viewer.userId, viewerRevision: viewer.viewerRevision,
  enabled: true, canManage: false, installationRevision, accessExpiresAt: binding.nonceExpiresAt,
  groups: [{
    id: groupId, version: 1, channelHint: "***5678", status: "active", expiresAt: at(900_000),
    direction: "inbound_ephemeral", messageType: "slash_command", hourlyLimit: 10,
  }],
  bindings: [binding],
};
const issue = { action: "issueNonce", installationRevision, bindingId: binding.id, expectedVersion: 1 } as const;
const result: SlackChannelResult = {
  board, receipt: { id: crypto.randomUUID(), replayed: false }, nonce: { value: "x".repeat(43), expiresAt: at(300_000) },
};

describe("Slack channel client", () => {
  const request = vi.mocked(requestResponse);
  const signal = new AbortController().signal;
  beforeEach(() => { request.mockReset(); });

  it("uses only the in-company route, forwarding the viewer and unique write key without caching", async () => {
    request.mockResolvedValueOnce(Response.json(board)).mockResolvedValueOnce(Response.json(result));
    const root = `/companies/${viewer.companyId}/coordination/channels/slack`;
    const headers = { "X-Coordination-User-Id": viewer.userId, "X-Coordination-Revision": viewer.viewerRevision };
    const options = { signal: expect.any(AbortSignal), mode: "same-origin", redirect: "error", cache: "no-store" };
    const key = crypto.randomUUID();
    await expect(slackChannelApi.board(viewer, signal)).resolves.toEqual(board);
    await expect(slackChannelApi.command(viewer, issue, key, signal)).resolves.toEqual(result);
    expect(request).toHaveBeenNthCalledWith(1, root, { ...options, method: "GET", headers, body: undefined });
    expect(request).toHaveBeenNthCalledWith(2, root + "/commands", {
      ...options, method: "POST", headers: { ...headers, "Idempotency-Key": key }, body: JSON.stringify(issue),
    });
  });

  it("only looks up the original key and input after a lost response, without retrying commands", async () => {
    const key = crypto.randomUUID();
    const replay = { ...result, receipt: { ...result.receipt, replayed: true }, nonce: null };
    request.mockRejectedValueOnce(new TypeError("network"))
      .mockRejectedValueOnce(new ApiError("", 404, null))
      .mockResolvedValueOnce(Response.json(replay));
    await expect(slackChannelApi.command(viewer, issue, key, signal)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
    await expect(slackChannelApi.receipt(viewer, issue, key, signal)).rejects.toMatchObject({ status: 404 });
    await expect(slackChannelApi.receipt(viewer, issue, key, signal)).resolves.toEqual(replay);
    const [path, options] = request.mock.calls[0];
    expect(request).toHaveBeenCalledTimes(3);
    for (const [url, init] of request.mock.calls.slice(1)) {
      expect(url).toBe(path.replace(/\/commands$/, "/receipt"));
      expect(init).toEqual({ ...options, signal: expect.any(AbortSignal) });
    }
  });

  it("requires a code-free replay and a current viewer for every lookup", async () => {
    const replay = { ...result, receipt: { ...result.receipt, replayed: true }, nonce: null };
    for (const invalid of [result, { ...result, nonce: null }, { ...replay, nonce: result.nonce },
      { ...replay, board: { ...board, userId: crypto.randomUUID() } },
      { ...replay, board: { ...board, viewerRevision: "c".repeat(64) } }]) {
      request.mockResolvedValueOnce(Response.json(invalid));
      await expect(slackChannelApi.receipt(viewer, issue, crypto.randomUUID(), signal)).rejects.toThrow();
    }
  });

  it.each([409, 412, 422])("propagates receipt status %i without falling back to commands", async status => {
    request.mockRejectedValueOnce(new ApiError("", status, null));
    await expect(slackChannelApi.receipt(viewer, issue, crypto.randomUUID(), signal)).rejects.toMatchObject({ status });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toMatch(/\/receipt$/);
  });

  it("bounds a stalled request even if the transport ignores cancellation", async () => {
    vi.useFakeTimers();
    try {
      request.mockReturnValue(new Promise(() => {}));
      const read = slackChannelApi.board(viewer, signal);
      const expired = expect(read).rejects.toMatchObject({ name: "TimeoutError" });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
      await expired;
      const controller = new AbortController();
      const write = slackChannelApi.command(viewer, issue, crypto.randomUUID(), controller.signal);
      controller.abort();
      await expect(write).rejects.toMatchObject({ name: "AbortError" });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports transport aborts but never dispatches an already cancelled lookup", async () => {
    request.mockRejectedValueOnce(new DOMException("", "AbortError"));
    await expect(slackChannelApi.board(viewer, signal)).rejects.not.toMatchObject({ name: "AbortError" });
    request.mockRejectedValueOnce({ name: "AbortError" });
    await expect(slackChannelApi.board(viewer, signal)).rejects.not.toMatchObject({ name: "AbortError" });
    const controller = new AbortController();
    controller.abort();
    await expect(slackChannelApi.receipt(viewer, issue, crypto.randomUUID(), controller.signal)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("accepts a legacy board or a manager's deadline and rejects disclosure to an ordinary viewer", async () => {
    const managed = { ...board, canManage: true, installationExpiresAt: at(1_200_000) };
    request.mockResolvedValueOnce(Response.json(managed))
      .mockResolvedValueOnce(Response.json({ ...board, installationExpiresAt: managed.installationExpiresAt }))
      .mockResolvedValueOnce(Response.json({ ...board, installationExpiresAt: null }))
      .mockResolvedValueOnce(Response.json(board));
    await expect(slackChannelApi.board({ ...viewer, roles: ["owner"] }, signal)).resolves.toEqual(managed);
    await expect(slackChannelApi.board(viewer, signal)).rejects.toThrow();
    await expect(slackChannelApi.board(viewer, signal)).resolves.toMatchObject({ installationExpiresAt: null });
    await expect(slackChannelApi.board(viewer, signal)).resolves.toEqual(board);
  });

  it("keeps an unconfigured company disabled and accepts only a code-free receipt on replay", async () => {
    const disabled = { ...board, enabled: false, installationRevision: null, groups: [], bindings: [], accessExpiresAt: null };
    const replay = { ...result, receipt: { ...result.receipt, replayed: true }, nonce: null };
    request.mockResolvedValueOnce(Response.json(disabled)).mockResolvedValueOnce(Response.json(replay));
    await expect(slackChannelApi.board(viewer, signal)).resolves.toEqual(disabled);
    expect(request).toHaveBeenCalledTimes(1);
    await expect(slackChannelApi.command(viewer, issue, crypto.randomUUID(), signal)).resolves.toEqual(replay);
  });

  it.each([
    { companyId: crypto.randomUUID() }, { viewerRevision: "c".repeat(64) }, { canManage: true },
    { accessExpiresAt: at(-1) }, { bindings: [{ ...binding, userHint: "U12345678" }] },
    { bindings: [{ ...binding, mine: false, userId: crypto.randomUUID(), nonceExpiresAt: null }] },
  ])("rejects stale, overbroad or unmasked projections on both paths", async change => {
    const invalid = { ...board, ...change };
    request.mockResolvedValueOnce(Response.json(invalid)).mockResolvedValueOnce(Response.json({ ...result, board: invalid }));
    await expect(slackChannelApi.board(viewer, signal)).rejects.toThrow();
    await expect(slackChannelApi.command(viewer, issue, crypto.randomUUID(), signal)).rejects.toThrow();
  });

  it("never accepts a code from a read, a replay or a different command", async () => {
    request.mockResolvedValueOnce(Response.json({ ...board, nonce: result.nonce }))
      .mockResolvedValueOnce(Response.json({ ...result, receipt: { ...result.receipt, replayed: true } }))
      .mockResolvedValueOnce(Response.json(result));
    await expect(slackChannelApi.board(viewer, signal)).rejects.toThrow();
    await expect(slackChannelApi.command(viewer, issue, crypto.randomUUID(), signal)).rejects.toThrow();
    await expect(slackChannelApi.command(viewer, {
      action: "revokeMember", bindingId: binding.id, expectedVersion: 2,
    }, crypto.randomUUID(), signal)).rejects.toThrow();
  });
});

describe("Slack permissions and one-time display", () => {
  const owner = { ...board, canManage: true };
  const grant = {
    action: "grantGroup", channelId: "C12345678", installationRevision, direction: "inbound_ephemeral",
    messageType: "slash_command", hourlyLimit: 1, expiresAt: at(600_000),
  } satisfies SlackChannelCommand;

  it("conceals on blur without interrupting work, and resumes only a suspended visible page", () => {
    const tab = new EventTarget();
    const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
    vi.stubGlobal("window", tab);
    vi.stubGlobal("document", page);
    const conceal = vi.fn();
    const pause = vi.fn();
    const resume = vi.fn();
    try {
      const stop = watchChannelPage({ conceal, pause, resume });
      tab.dispatchEvent(new Event("blur"));
      expect(conceal).toHaveBeenCalledOnce();
      tab.dispatchEvent(new Event("focus"));
      tab.dispatchEvent(new Event("pageshow"));
      expect(pause).not.toHaveBeenCalled();
      expect(resume).not.toHaveBeenCalled();
      page.visibilityState = "hidden";
      page.dispatchEvent(new Event("visibilitychange"));
      expect(pause).toHaveBeenCalledWith(false);
      tab.dispatchEvent(new Event("focus"));
      expect(resume).not.toHaveBeenCalled();
      tab.dispatchEvent(new Event("pagehide"));
      expect(pause).toHaveBeenLastCalledWith(true);
      page.visibilityState = "visible";
      page.dispatchEvent(new Event("visibilitychange"));
      tab.dispatchEvent(new Event("pageshow"));
      tab.dispatchEvent(new Event("focus"));
      expect(resume).toHaveBeenCalledOnce();
      stop();
      tab.dispatchEvent(new Event("blur"));
      tab.dispatchEvent(new Event("pagehide"));
      expect(conceal).toHaveBeenCalledOnce();
      expect(pause).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps a draft through a temporary check only within its original grant and membership", () => {
    const installed = { ...owner, installationExpiresAt: at(1_200_000) };
    const group = installed.groups[0];
    const members = new Map([[viewer.userId, ""]]);
    const draft = { ...grantDraft(installed, group), userId: viewer.userId };
    expect(canResumeGrant(draft, undefined, members, now)).toBe(true);
    expect(canResumeGrant(draft, { ...installed }, members, now)).toBe(true);
    expect(canResumeGrant(draft, undefined, members, Date.parse(group.expiresAt))).toBe(false);
    expect(canResumeGrant(draft, installed, new Map(), now)).toBe(false);
    for (const change of [
      { companyId: crypto.randomUUID() }, { userId: crypto.randomUUID() }, { viewerRevision: "c".repeat(64) },
      { canManage: false }, { enabled: false }, { installationRevision: "c".repeat(64) },
      { groups: [] }, { groups: [{ ...group, version: group.version + 1 }] },
      { groups: [{ ...group, status: "invalid" as const }] },
    ]) expect(canResumeGrant(draft, { ...installed, ...change }, members, now)).toBe(false);
    const create = grantDraft(installed);
    expect(canResumeGrant(create, undefined, members, Date.parse(group.expiresAt))).toBe(true);
    expect(canResumeGrant(create, undefined, members, Date.parse(installed.installationExpiresAt))).toBe(false);
  });

  it("gates the entire session refresh even when the id does not change", () => {
    const id = "session";
    const data = { session: { id, userId: viewer.userId }, user: { id: viewer.userId } };
    const state = { status: "success", fetchStatus: "idle", isInvalidated: false, data } as const;
    expect(channelSession(state, id, viewer.userId)).toBe("verified");
    expect(channelSession({ ...state, fetchStatus: "fetching" }, id, viewer.userId)).toBe("refreshing");
    expect(channelSession({ ...state, isInvalidated: true }, id, viewer.userId)).toBe("lost");
    expect(channelSession({ ...state, data: null }, id, viewer.userId)).toBe("lost");
    expect(channelSession(undefined, id, viewer.userId)).toBe("lost");
    expect(channelSession(state, "different", viewer.userId)).toBe("lost");
    expect(channelSession(state, id, crypto.randomUUID())).toBe("lost");
    expect(channelSession({ ...state, status: "error" }, id, viewer.userId)).toBe("lost");
    expect(channelSession({ ...state, data: { ...data } }, id, viewer.userId)).toBe("verified");
  });

  it("allows reconciliation after an effect changed its target, within the original authority", () => {
    const revoke = { action: "revokeMember", bindingId: binding.id, expectedVersion: 2 } as const;
    const removed = { ...board, groups: [], bindings: [], enabled: false, installationRevision: null, accessExpiresAt: null };
    expect(canSubmit(removed, [], revoke, now)).toBe(false);
    expect(canCheckReceipt(removed, [], revoke, now)).toBe(true);
    expect(canSubmit(board, [], issue, now)).toBe(false);
    expect(canCheckReceipt(board, [], issue, now)).toBe(true);
    expect(canCheckReceipt({ ...board, installationRevision: "c".repeat(64) }, [], issue, now)).toBe(false);
    expect(canCheckReceipt({ ...board, accessExpiresAt: at(-1) }, [], issue, now)).toBe(false);
    expect(canCheckReceipt(removed, [], issue, now)).toBe(false);
    expect(canCheckReceipt(owner, [], grant, now)).toBe(true);
    expect(canCheckReceipt(board, [], grant, now)).toBe(false);
  });

  it("requires a live parent group for a nonce lookup even when the member still appears pending", () => {
    for (const groups of [[], [{ ...board.groups[0], expiresAt: at(0) }], [{ ...board.groups[0], status: "invalid" as const }]]) {
      expect(canCheckReceipt({ ...board, groups }, [], issue, now)).toBe(false);
    }
    expect(canCheckReceipt({ ...board, bindings: [{ ...binding, status: "bound" }] }, [], issue, now)).toBe(true);
  });

  it("uses the installation limit for both grants, never the nearest unrelated nonce deadline", () => {
    const limited = { ...owner, installationExpiresAt: at(600_000) };
    const members = [{ userId: viewer.userId, name: "", canApprove: false }];
    const member = {
      action: "grantMember", groupId, expectedVersion: 1, installationRevision,
      userId: viewer.userId, slackUserId: "U12345678", expiresAt: at(600_000),
    } satisfies SlackChannelCommand;
    for (const command of [grant, member]) {
      expect(canSubmit(limited, members, command, now)).toBe(true);
      expect(canSubmit(limited, members, { ...command, expiresAt: at(600_001) }, now)).toBe(false);
      expect(canSubmit(owner, members, command, now)).toBe(true);
    }
  });

  it("limits grants to the current installation, group version and visible directory", () => {
    const members = [{ userId: viewer.userId, name: "", canApprove: false }];
    const member = {
      action: "grantMember", groupId, expectedVersion: 1, installationRevision,
      userId: viewer.userId, slackUserId: "U12345678", expiresAt: at(600_000),
    } satisfies SlackChannelCommand;
    expect(canSubmit(board, members, grant, now)).toBe(false);
    expect(canSubmit(owner, members, grant, now)).toBe(true);
    expect(canSubmit(owner, members, member, now)).toBe(true);
    expect(canSubmit(owner, [], member, now)).toBe(false);
    expect(canSubmit(owner, members, { ...member, expectedVersion: 2 }, now)).toBe(false);
    expect(canSubmit(owner, members, { ...member, expiresAt: at(900_001) }, now)).toBe(false);
    expect(canSubmit(owner, members, { ...member, installationRevision: "c".repeat(64) }, now)).toBe(false);
    for (const change of [{ hourlyLimit: 0 }, { hourlyLimit: 121 }, { direction: "outbound" }, { messageType: "chat" }]) {
      expect(slackChannelCommandSchema.safeParse({ ...grant, ...change }).success).toBe(false);
    }
  });

  it("permits revocation of inactive grants but never mints a code for another member", () => {
    const disabled = { ...board, enabled: false, installationRevision: null };
    const remove = { action: "revokeMember", bindingId: binding.id, expectedVersion: 2 } as const;
    const revokeGroup = { action: "revokeGroup", groupId, expectedVersion: 1 } as const;
    const renew = { ...issue, expectedVersion: 2 };
    expect(canSubmit(disabled, [], remove, now)).toBe(true);
    expect(canSubmit(disabled, [], revokeGroup, now)).toBe(false);
    expect(canSubmit({ ...disabled, canManage: true }, [], revokeGroup, now)).toBe(true);
    expect(canSubmit({ ...disabled, canManage: true }, [], grant, now)).toBe(false);
    expect(canSubmit(disabled, [], renew, now)).toBe(false);
    expect(canSubmit(board, [], renew, now)).toBe(true);
    expect(canSubmit(owner, [], issue, now)).toBe(false);
    const other = { ...binding, mine: false, userId: crypto.randomUUID(), nonceExpiresAt: null };
    expect(canSubmit({ ...owner, bindings: [other] }, [], renew, now)).toBe(false);
    expect(canSubmit({ ...owner, bindings: [{ ...other, status: "invalid" }] }, [], remove, now)).toBe(true);
  });

  it("discards the code at expiry, rotation, account change, reissue, confirmation or revocation", () => {
    const code = issuedCode(issue, result, now)!;
    expect(codeMatches(code, board, now + 299_999)).toBe(true);
    expect(codeMatches(code, { ...board, accessExpiresAt: null }, now + 300_000)).toBe(false);
    expect(issuedCode(issue, { ...result, nonce: null }, now)).toBeNull();
    expect(issuedCode({ ...issue, expectedVersion: 2 }, result, now)).toBeNull();
    const changes: Partial<SlackChannelBoard>[] = [
      { companyId: crypto.randomUUID() }, { userId: crypto.randomUUID() }, { viewerRevision: "c".repeat(64) },
      { installationRevision: "c".repeat(64) }, { accessExpiresAt: at(-1) }, { enabled: false },
      { groups: [] }, { bindings: [] }, { groups: [{ ...board.groups[0], status: "invalid" }] },
      { bindings: [{ ...binding, version: 3 }] }, { bindings: [{ ...binding, status: "bound" }] },
      { bindings: [{ ...binding, nonceExpiresAt: at(299_000) }] },
    ];
    for (const change of changes) expect(codeMatches(code, { ...board, ...change }, now)).toBe(false);
  });

  it("keeps the original access deadline even while the channel projection is detached", () => {
    const other = { ...owner.groups[0], id: crypto.randomUUID(), expiresAt: at(30_000) };
    const limited = { ...owner, groups: [...owner.groups, other], installationExpiresAt: at(1_200_000), accessExpiresAt: other.expiresAt };
    const code = issuedCode(issue, { ...result, board: limited }, now)!;
    expect(code.deadline).toBe(now + 30_000);
    expect(codeMatches(code, board, now + 30_000)).toBe(false);
    expect(canCheckReceipt(board, [], issue, now + 30_000)).toBe(true);
  });

  it("indexes a full projection once rather than scanning members per group", () => {
    let reads = 0;
    const bindings = Array.from({ length: 1000 }, (_, index) => ({
      ...binding, get groupId() { reads++; return String(index % 100); },
    }));
    const groups = groupBindings(bindings);
    expect(groups.size).toBe(100);
    expect(groups.get("0")).toHaveLength(10);
    expect(reads).toBeLessThanOrEqual(1100);
  });
});
