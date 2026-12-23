import { describe, expect, it, vi } from "vitest";
import { industryCommandSchema, type IndustryBatch, type IndustryBoard, type IndustryCommand, type IndustryDetail } from "@paperclipai/shared";
import { requestResponse } from "./client";
import {
  canRunIndustry, guardIndustryWrite, industryApi, industryAssignmentActive, industryRequestKey, industryRequestState,
  industryWorkspaceKey, nextIndustryAssignmentExpiry,
} from "./industry";

vi.mock("./client", () => ({
  requestResponse: vi.fn(),
  ApiError: class extends Error {
    constructor(message: string, public readonly status: number) { super(message); }
  },
}));
vi.mock("./response", () => ({ readApiJson: (response: Response) => response.json() }));

const signal = new AbortController().signal;
const id = () => crypto.randomUUID();

function scope() {
  const account = { companyId: id(), userId: id() };
  const viewer = { ...account, viewerRevision: "a".repeat(64) };
  const target = { quoteId: id(), issueId: id(), viewerRevision: viewer.viewerRevision };
  const board: IndustryBoard = {
    companyId: viewer.companyId, viewerRevision: viewer.viewerRevision, accessExpiresAt: null, canManage: true, batches: [],
  };
  const detail: IndustryDetail = { ...board, ...target, quoteVersion: 1, candidates: [], lines: [], batches: [] };
  const batch: IndustryBatch = {
    id: id(), issueId: target.issueId, quoteId: target.quoteId, quoteVersion: 1, version: 3,
    roles: [], assignments: [], lines: [], report: null, totals: [], registered: 0, failed: 0, unknown: 0,
    createdAt: new Date().toISOString(), timeZone: "UTC", schedule: {
      weekday: 5, hour: 17, minute: 0, timeZone: "UTC", template: "outstanding", escalateAfterHours: 24,
      endsAt: new Date(Date.now() + 86400000).toISOString(),
    },
  };
  const revoke: IndustryCommand = {
    action: "assign", batchId: batch.id, quoteId: target.quoteId, expectedVersion: batch.version,
    role: "follow", userId: null, expiresAt: null,
  };
  return { account, viewer, target, board, detail, batch, revoke };
}

describe("industry session and quote projection", () => {
  it("only requests the board until a matching current quote is opened", async () => {
    const { account, target, board, detail } = scope();
    const root = `/companies/${account.companyId}/industry`;
    const read = vi.mocked(requestResponse).mockClear()
      .mockResolvedValueOnce(Response.json(board))
      .mockResolvedValueOnce(Response.json({ ...board, canManage: false }))
      .mockResolvedValueOnce(Response.json({ ...board, viewerRevision: "b".repeat(64) }))
      .mockResolvedValueOnce(Response.json(board)).mockResolvedValueOnce(Response.json(detail));
    for (const selection of [null, target, target]) {
      expect((await industryApi.load(account, selection, signal)).detail).toBeNull();
    }
    expect(read).toHaveBeenCalledTimes(3);
    expect(read).toHaveBeenCalledWith(root, {
      headers: { "X-Coordination-User-Id": account.userId }, signal, cache: "no-store",
    });
    expect((await industryApi.load(account, target, signal)).detail).toEqual(detail);
    expect(read).toHaveBeenLastCalledWith(`${root}/quotes/${target.quoteId}`, {
      headers: { "X-Coordination-User-Id": account.userId, "X-Coordination-Revision": board.viewerRevision },
      signal, cache: "no-store",
    });
  });

  it("rejects a stale session, cross-scope batch, expired grant or wider P1 response", async () => {
    const { account, target, detail, batch } = scope();
    for (const invalid of [
      { companyId: id() }, { issueId: id() }, { quoteId: id() }, { viewerRevision: "b".repeat(64) },
      { batches: [{ ...batch, quoteId: id() }] }, { accessExpiresAt: new Date(0).toISOString() },
      { pricing: {} }, { grants: [] },
    ]) {
      vi.mocked(requestResponse).mockResolvedValueOnce(Response.json({ ...detail, ...invalid }));
      await expect(industryApi.detail(account, target, signal)).rejects.toThrow();
    }
  });

  it("limits review-only projections to their own assignment and management summary", async () => {
    const { account, target, detail, batch } = scope();
    batch.roles = ["review"];
    batch.assignments = [{ role: "review", userId: account.userId, expiresAt: batch.schedule.endsAt }];
    const projection = { ...detail, canManage: false, batches: [batch] };
    vi.mocked(requestResponse).mockResolvedValueOnce(Response.json(projection));
    await expect(industryApi.detail(account, target, signal)).resolves.toEqual(projection);
    for (const extra of [
      { candidates: [{ userId: id(), name: "" }] },
      { batches: [{ ...batch, assignments: [{ ...batch.assignments[0], userId: id() }] }] },
      { batches: [{ ...batch, assignments: [] }] },
      { batches: [{ ...batch, assignments: [{ ...batch.assignments[0], role: "receive" }] }] },
      { lines: [{ lineId: id(), lineNo: 1, lineVersion: 1, source: { source: id(), version: "1" },
        originalSku: null, sku: "A", quantity: 1, unit: "pc" }] },
    ]) {
      vi.mocked(requestResponse).mockResolvedValueOnce(Response.json({ ...projection, ...extra }));
      await expect(industryApi.detail(account, target, signal)).rejects.toMatchObject({ status: 404 });
    }
  });

  it("does not grant execution to owners or restore an expired or revoked role on replay", () => {
    const { viewer, detail, batch, revoke } = scope();
    detail.batches = [batch];
    const report: IndustryCommand = {
      action: "submitReport", quoteId: detail.quoteId, batchId: batch.id, expectedVersion: batch.version,
      dueAt: new Date().toISOString(), evidence: null, correction: null, minutes: 0,
    };
    const { userId } = viewer;
    expect(canRunIndustry(detail, userId, batch.id, revoke)).toBe(true);
    expect(canRunIndustry(detail, userId, batch.id, report)).toBe(false);
    detail.canManage = false;
    batch.roles = ["follow"];
    batch.assignments = [{ role: "follow", userId, expiresAt: batch.schedule.endsAt }];
    expect(canRunIndustry(detail, userId, batch.id, revoke)).toBe(false);
    expect(canRunIndustry(detail, userId, batch.id, report)).toBe(true);
    expect(canRunIndustry(detail, id(), batch.id, report)).toBe(false);
    expect(canRunIndustry(detail, userId, id(), report)).toBe(false);
    batch.version++;
    expect(canRunIndustry(detail, userId, batch.id, report)).toBe(false);
    expect(canRunIndustry(detail, userId, batch.id, report, true)).toBe(true);
    expect(canRunIndustry({ ...detail, accessExpiresAt: new Date(0).toISOString() }, userId, batch.id, report, true)).toBe(false);
    batch.roles = ["review"];
    expect(canRunIndustry(detail, userId, batch.id, report, true)).toBe(false);
    batch.roles = ["follow"];
    batch.assignments[0].expiresAt = new Date(0).toISOString();
    expect(canRunIndustry(detail, userId, batch.id, report, true)).toBe(false);
  });

  it("keeps the original deadline for an inactive holder without granting their new membership authority", async () => {
    const { account, detail, batch, target, revoke } = scope();
    const previous = { role: "follow" as const, userId: account.userId, expiresAt: batch.schedule.endsAt, inactive: true as const };
    batch.assignments = [previous];
    batch.roles = ["follow"];
    detail.candidates = [{ userId: previous.userId, name: "成员" }];
    detail.batches = [batch];
    vi.mocked(requestResponse).mockResolvedValueOnce(Response.json(detail));
    const result = await industryApi.detail(account, target, signal);
    expect(result.batches[0].assignments[0]).toEqual(previous);
    expect(industryAssignmentActive(previous)).toBe(false);
    const command: IndustryCommand = {
      action: "reconcile", quoteId: detail.quoteId, batchId: batch.id, expectedVersion: batch.version,
      lineId: id(), outcome: "verified", evidence: { source: "A", version: "1" },
    };
    expect(canRunIndustry(result, account.userId, batch.id, command)).toBe(false);
    expect(canRunIndustry(result, account.userId, batch.id, command, true)).toBe(false);
    expect(canRunIndustry(result, account.userId, batch.id, revoke)).toBe(true);
    expect(industryCommandSchema.safeParse({ ...revoke, ...previous }).success).toBe(false);
    expect(industryCommandSchema.safeParse({ ...revoke, userId: previous.userId, expiresAt: previous.expiresAt }).success).toBe(true);
    vi.mocked(requestResponse).mockResolvedValueOnce(Response.json({ ...detail, canManage: false, candidates: [] }));
    await expect(industryApi.detail(account, target, signal)).rejects.toThrow();
  });

  it("only schedules a soft refresh for another active holder's next deadline", () => {
    const { viewer, detail, batch } = scope();
    const now = Date.now();
    const at = (delta: number) => new Date(now + delta).toISOString();
    detail.batches = [batch];
    batch.assignments = [
      { role: "follow", userId: viewer.userId, expiresAt: at(1) },
      { role: "receive", userId: id(), expiresAt: at(2), inactive: true },
      { role: "review", userId: id(), expiresAt: at(-1) },
      { role: "inspect", userId: id(), expiresAt: at(10000) },
    ];
    expect(nextIndustryAssignmentExpiry(detail, viewer.userId, now)).toBe(now + 10000);
    expect(nextIndustryAssignmentExpiry(detail, viewer.userId, now + 10000)).toBe(Infinity);
    expect(detail.accessExpiresAt).toBeNull();
  });

  it("preserves unrelated drafts and original-key replay while checking each role independently", async () => {
    const { viewer, board, detail, batch } = scope();
    detail.batches = [batch];
    const { userId } = viewer;
    batch.roles = ["receive", "inspect"];
    batch.assignments = batch.roles.map(role => ({ role, userId, expiresAt: batch.schedule.endsAt }));
    const fact = { batchId: batch.id, quoteId: detail.quoteId, expectedVersion: batch.version, lineId: id() };
    const document = { system: "A", number: "1", position: "1", evidence: { source: "R", version: "1" } };
    const receive: IndustryCommand = { action: "receive", ...fact, document, quantity: 1 };
    const inspect: IndustryCommand = {
      action: "inspect", ...fact, arrivalId: id(), qualified: 1, rejected: 0,
      document: { ...document, number: "2", evidence: { source: "I", version: "1" } },
    };
    const state = (command: IndustryCommand, ready: boolean, replay = true) =>
      industryRequestState(viewer, batch.id, command, { board, detail }, ready, replay);
    const workspace = industryWorkspaceKey(viewer, detail.quoteId, batch.id);
    const key = await industryRequestKey(viewer, inspect);
    expect(state(receive, true, false)).toBe("ready");
    expect(state(inspect, true, false)).toBe("ready");
    batch.roles = ["inspect"];
    batch.version++;
    expect(state(receive, true)).toBe("denied");
    expect(state(inspect, true, false)).toBe("stale");
    expect(state(inspect, false)).toBe("checking");
    expect(state(inspect, true)).toBe("ready");
    expect(industryRequestState(viewer, batch.id, inspect, { board, detail: null }, true, true)).toBe("denied");
    expect(industryRequestState(viewer, batch.id, inspect,
      { board: { ...board, viewerRevision: "b".repeat(64) }, detail }, true, true)).toBe("denied");
    expect(industryWorkspaceKey(viewer, detail.quoteId, batch.id)).toBe(workspace);
    expect(industryWorkspaceKey(viewer, detail.quoteId, id())).not.toBe(workspace);
    expect(industryWorkspaceKey(viewer, id(), batch.id)).not.toBe(workspace);
    expect(await industryRequestKey(viewer, inspect)).toBe(key);
    for (const change of [{ userId: id() }, { companyId: id() }, { viewerRevision: "b".repeat(64) }]) {
      expect(industryWorkspaceKey({ ...viewer, ...change }, detail.quoteId, batch.id)).not.toBe(workspace);
    }
    batch.assignments[1].inactive = true;
    expect(state(inspect, true)).toBe("denied");
    expect(state(inspect, false)).toBe("denied");
  });

  it.each([true, false])("guards unresolved writes even after forgetting the private form (SubtleCrypto %s)", async secure => {
    const app = {};
    const { viewer, revoke } = scope();
    const other = { ...viewer, viewerRevision: "b".repeat(64) };
    if (!secure) vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
    try {
      const start = async (actor = viewer) => guardIndustryWrite(app, actor, revoke, await industryRequestKey(actor, revoke));
      const first = await start();
      expect(first.repeated).toBe(false);
      const repeated = await start();
      expect(repeated).toMatchObject({ repeated: true, key: first.key });
      expect((await start(other)).repeated).toBe(false);
      expect((await start()).key).toBe(first.key);
      repeated.settle();
      expect((await start()).repeated).toBe(false);
    } finally {
      if (!secure) vi.unstubAllGlobals();
    }
  });

  it("keeps an opaque same-command key and only accepts a matching action and batch receipt", async () => {
    const { viewer, revoke, batch } = scope();
    const key = await industryRequestKey(viewer, revoke);
    expect(await industryRequestKey(viewer, { ...revoke })).toBe(key);
    expect(await industryRequestKey({ ...viewer, viewerRevision: "b".repeat(64) }, revoke)).not.toBe(key);
    expect(await industryRequestKey(viewer, { ...revoke, role: "inspect" })).not.toBe(key);
    const receipt = { id: id(), batchId: batch.id, version: 4, replayed: true };
    const post = vi.mocked(requestResponse).mockClear()
      .mockResolvedValueOnce(Response.json({ action: "receive", receipt }))
      .mockResolvedValueOnce(Response.json({ action: "assign", receipt: { ...receipt, batchId: id() } }))
      .mockResolvedValueOnce(Response.json({ action: "assign", receipt }));
    await expect(industryApi.command(viewer, revoke, key, signal)).rejects.toThrow();
    await expect(industryApi.command(viewer, revoke, key, signal)).rejects.toThrow();
    await expect(industryApi.command(viewer, revoke, key, signal)).resolves.toEqual({ action: "assign", receipt });
    expect(post).toHaveBeenCalledTimes(3);
    for (const [path, init] of post.mock.calls) {
      expect(path).toBe(`/companies/${viewer.companyId}/industry/commands`);
      expect(init).toEqual({
        method: "POST", cache: "no-store", signal, body: JSON.stringify(revoke),
        headers: { "X-Coordination-User-Id": viewer.userId, "X-Coordination-Revision": viewer.viewerRevision, "Idempotency-Key": key },
      });
    }
  });

  it("rejects substituted or duplicated preflight rows even when the row count matches", async () => {
    const { viewer, detail, batch } = scope();
    const lines = Array.from({ length: 500 }, () => ({
      lineId: id(), lineVersion: 1, sku: "A", originalSku: null, quantity: 1, unit: "pc", outcome: "verified" as const,
      document: { system: "A", number: id(), position: "1", evidence: { source: id(), version: "1" } },
    }));
    const command: IndustryCommand = {
      action: "preflight", quoteId: detail.quoteId, quoteVersion: 1, lines, schedule: batch.schedule,
      assignments: (["follow", "receive", "inspect", "review"] as const)
        .map(role => ({ role, userId: id(), expiresAt: batch.schedule.endsAt })),
    };
    const rows = lines.map(({ lineId }) => ({ lineId, status: "ready", reason: null }));
    for (const mismatch of [rows[1], { ...rows[0], lineId: id() }]) {
      vi.mocked(requestResponse).mockResolvedValueOnce(Response.json({
        action: "preflight", preflight: { digest: "a".repeat(64), lines: [mismatch, ...rows.slice(1)] },
      }));
      await expect(industryApi.command(viewer, command, id(), signal)).rejects.toThrow("预检明细");
    }
  });
});
