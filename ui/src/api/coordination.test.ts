import { describe, expect, it, vi } from "vitest";
import type { CoordinationBoard } from "@paperclipai/shared";
import { BoardAttempts, uncertainWrite } from "@/components/coordination/BoardAttempts";
import { api, ApiError, requestResponse } from "./client";
import { coordinationApi } from "./coordination";

vi.mock("./client", () => ({
  requestResponse: vi.fn(),
  api: { post: vi.fn() },
  ApiError: class extends Error {
    constructor(message: string, public readonly status: number) { super(message); }
  },
}));
vi.mock("./response", () => ({ readApiJson: (response: Response) => response.json() }));

function emptyBoard(): CoordinationBoard {
  return {
    companyId: crypto.randomUUID(), userId: crypto.randomUUID(), viewerRevision: "a".repeat(64),
    accessExpiresAt: null, roles: [], canBind: false, canPropose: false, members: [], agents: [],
    goals: [], issues: [], bindingIssues: [], bindings: [], cards: [], proposals: [], todo: [], waiting: [],
  };
}

describe("coordination client", () => {
  const signal = new AbortController().signal;

  it("binds the initial read to the account, then pins the revision on private reads", async () => {
    const board = emptyBoard();
    const scope = { companyId: board.companyId, userId: board.userId };
    const root = `/companies/${board.companyId}/coordination`;
    vi.mocked(requestResponse).mockResolvedValueOnce(Response.json(board)).mockResolvedValueOnce(Response.json([]));
    const current = await coordinationApi.board(scope, signal);
    expect(requestResponse).toHaveBeenLastCalledWith(root, {
      signal, cache: "no-store", headers: { "X-Coordination-User-Id": scope.userId },
    });
    expect(await coordinationApi.notes(current, signal)).toEqual([]);
    expect(requestResponse).toHaveBeenLastCalledWith(root + "/notes", {
      signal, cache: "no-store",
      headers: { "X-Coordination-User-Id": scope.userId, "X-Coordination-Revision": board.viewerRevision },
    });
  });

  it.each(["companyId", "userId"])("rejects a response for a different %s", async key => {
    const board = emptyBoard();
    vi.mocked(requestResponse).mockResolvedValueOnce(Response.json({ ...board, [key]: crypto.randomUUID() }));
    await expect(coordinationApi.board(board, signal)).rejects.toMatchObject({ status: 401 });
  });

  it("rejects private records with an unexpected response shape", async () => {
    const board = emptyBoard();
    vi.mocked(requestResponse).mockResolvedValueOnce(Response.json([{ content: "private" }]));
    await expect(coordinationApi.notes(board, signal)).rejects.toThrow("无法核对个人记录");
  });

  it("discards a late detail from another task even with a valid shape", async () => {
    const board = emptyBoard();
    const issueId = crypto.randomUUID();
    const now = new Date().toISOString();
    const person = board.userId;
    const detail = {
      id: crypto.randomUUID(), issueId, version: 1, createdAt: now, goalId: crypto.randomUUID(),
      executorUserId: person, ownerUserId: person, reviewerUserId: person, actions: [], status: "assigned",
      claimedAt: null, lastProgressAt: null, nextCheckinAt: now, finalDeadlineAt: now, accessExpiresAt: null,
      spec: {
        executorUserId: person, ownerUserId: person, reviewerUserId: person, bindingId: null,
        agentId: null, backupBindingId: null, audienceUserIds: [person], nextCheckinAt: now, finalDeadlineAt: now,
        inputs: [{ lineId: "1", version: 1, evidence: { source: "s", version: "1" } }],
        output: "a", acceptance: "b", budgetCents: 0,
      },
      managementOnly: false, spentBaselineCents: 0, hasPendingConflict: false,
      firstDecision: null, decision: null, history: [], delivery: null, wait: null, takeover: null, pausedFrom: null,
      followUps: [], requests: [], facts: [], proposals: [], blockers: [],
    };
    vi.mocked(requestResponse).mockResolvedValueOnce(Response.json(detail)).mockResolvedValueOnce(Response.json(detail));
    await expect(coordinationApi.card(board, issueId, signal)).resolves.toEqual(detail);
    await expect(coordinationApi.card(board, crypto.randomUUID(), signal)).rejects.toThrow("无法核对任务详情");
  });

  it("sends the same command and key after a gateway timeout and a rate limit, only confirming on the receipt", async () => {
    const viewer = emptyBoard();
    const attempts = new BoardAttempts({});
    const confirmed = vi.fn();
    const command = { action: "claim" as const, issueId: crypto.randomUUID(), expectedVersion: 7 };
    const { attempt } = await attempts.prepare(viewer, command, confirmed);
    const post = vi.mocked(api.post).mockClear()
      .mockRejectedValueOnce(new ApiError("timeout", 504, null))
      .mockRejectedValueOnce(new ApiError("rate limit", 429, null))
      .mockResolvedValueOnce({ board: viewer, receipt: { id: crypto.randomUUID(), replayed: true } });
    for (const [index, status] of [504, 429].entries()) {
      const current = attempts.list()[0] ?? attempt;
      expect(attempts.start(current, index > 0)).toBe(true);
      const error = await coordinationApi.command(viewer, current.input, current.key, signal).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ status });
      expect(uncertainWrite((error as ApiError).status, false)).toBe(true);
      attempts.uncertain(current);
      expect(confirmed).not.toHaveBeenCalled();
      expect(post).toHaveBeenCalledTimes(index + 1);
    }
    const last = attempts.list()[0];
    expect(attempts.start(last, true)).toBe(true);
    const result = await coordinationApi.command(viewer, last.input, last.key, signal);
    expect(result.receipt.replayed).toBe(true);
    attempts.settle(last, "confirmed");
    expect(confirmed).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledTimes(3);
    for (const [, body, options] of post.mock.calls) {
      expect(body).toEqual(command);
      expect(options?.headers?.["Idempotency-Key"]).toBe(attempt.key);
    }
  });

  it("checks a replayed receipt against the original viewer and preserves the exact command and key", async () => {
    const board = emptyBoard();
    const command = { action: "claim" as const, issueId: crypto.randomUUID(), expectedVersion: 7 };
    const key = crypto.randomUUID();
    const receipt = { id: crypto.randomUUID(), replayed: true };
    vi.mocked(api.post).mockResolvedValueOnce({ board: { ...board, viewerRevision: "b".repeat(64) }, receipt });
    await expect(coordinationApi.command(board, command, key, signal)).rejects.toMatchObject({ status: 412 });
    expect(api.post).toHaveBeenLastCalledWith(`/companies/${board.companyId}/coordination/commands`, command, {
      signal, headers: {
        "X-Coordination-User-Id": board.userId, "X-Coordination-Revision": board.viewerRevision, "Idempotency-Key": key,
      },
    });
  });
});
