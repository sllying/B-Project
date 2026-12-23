import { describe, expect, it, vi } from "vitest";
import type { ExecutionBoard, ExecutionCard, ExecutionCommand, ExecutionPreview } from "@paperclipai/shared";
import { ExecutionRequests, scheduleExecutionDeadline, showExecutionEntry } from "@/components/execution/ExecutionRequests";
import { executionPoints } from "@/components/execution/ExecutionFormat";
import { api, ApiError, requestResponse } from "./client";
import { executionApi } from "./execution";

vi.mock("./client", () => ({
  requestResponse: vi.fn(),
  api: { post: vi.fn() },
  ApiError: class extends Error {
    constructor(message: string, public readonly status: number) { super(message); }
  },
}));
vi.mock("./response", () => ({ readApiJson: (response: Response) => response.json() }));

const signal = new AbortController().signal;
const uuid = () => crypto.randomUUID();
const past = new Date(0).toISOString();
const future = new Date(Date.now() + 60_000).toISOString();

function card(): ExecutionCard {
  const preview: ExecutionPreview = {
    input: {
      status: "active", inputCount: 1, blockerCount: 0, pendingHelpCount: 0, followUpCount: 0,
      nextCheckin: "within_day", finalDeadline: "later",
    },
    purpose: "card_risk", recipient: "r", processingLocation: "l", provider: "p", model: "m",
    rateVersion: 1, estimatedUnits: "1", maxUnits: "2", reconciliationSeconds: 30,
    expiresAt: future, digest: "a".repeat(64),
  };
  return {
    companyId: uuid(), userId: uuid(), viewerRevision: "b".repeat(64), accessExpiresAt: null,
    issueId: uuid(), expectedVersion: 2, remainingUnits: null, preview: null, blockers: [], actions: ["execute"],
    effect: {
      id: uuid(), version: 3, status: "approved", createdAt: past, expiresAt: future, preview,
      candidate: null, decision: null, settlement: "none", chargedUnits: null, reconcileBy: null,
      invocationId: null, receiptId: uuid(),
    },
  };
}

function execute(view: ExecutionCard): Extract<ExecutionCommand, { action: "execute" }> {
  return {
    action: "execute", issueId: view.issueId, expectedVersion: view.expectedVersion,
    effectId: view.effect!.id, effectVersion: view.effect!.version, digest: view.effect!.preview.digest,
  };
}

describe("private execution requests", () => {
  it("only offers the entry to the current executor, reviewer or company owner with full card access", () => {
    const task = { managementOnly: false, executorUserId: uuid(), reviewerUserId: uuid() };
    const userId = uuid();
    expect(showExecutionEntry({ userId, roles: ["admin", "employee", "supervisor"] }, task)).toBe(false);
    expect(showExecutionEntry({ userId: task.executorUserId, roles: [] }, task)).toBe(false);
    expect(showExecutionEntry({ userId: task.executorUserId, roles: ["employee"] }, task)).toBe(true);
    expect(showExecutionEntry({ userId: task.reviewerUserId, roles: ["employee"] }, task)).toBe(true);
    const owner = { userId, roles: ["owner" as const, "employee" as const] };
    expect(showExecutionEntry(owner, task)).toBe(true);
    expect(showExecutionEntry(owner, { ...task, managementOnly: true })).toBe(false);
  });

  it("only reads the selected card without coalescing another viewer or loading enterprise usage", async () => {
    const view = card();
    const read = vi.mocked(requestResponse).mockClear().mockResolvedValueOnce(Response.json(view));
    await expect(executionApi.card(view, view.issueId, signal)).resolves.toEqual(view);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(`/companies/${view.companyId}/execution/cards/${view.issueId}`, {
      signal, cache: "no-store", headers: { "X-Coordination-User-Id": view.userId },
    });
    for (const change of [
      { issueId: uuid() }, { companyId: uuid() }, { userId: uuid() }, { viewerRevision: "c".repeat(64) },
      { accessExpiresAt: past }, { extra: "unexpected" },
    ]) {
      read.mockResolvedValueOnce(Response.json({ ...view, ...change }));
      await expect(executionApi.card(view, view.issueId, signal)).rejects.toThrow();
    }
  });

  it("keeps a timeout and missing receipt unresolved, using the same body and key only on the lookup route", async () => {
    const view = card();
    const requests = new ExecutionRequests();
    const input = execute(view);
    const attempt = requests.begin(view, input)!;
    const id = uuid();
    const post = vi.mocked(api.post).mockClear()
      .mockRejectedValueOnce(new ApiError("timeout", 504, null))
      .mockRejectedValueOnce(new ApiError("missing", 404, null))
      .mockResolvedValueOnce({ id });
    await expect(executionApi.command(attempt, signal)).rejects.toMatchObject({ status: 504 });
    input.digest = "d".repeat(64);
    expect(requests.begin(view, execute(view))).toBeUndefined();
    expect(requests.begin(view, input)).toBeUndefined();
    expect(requests.list({ ...view, expectedVersion: 3 })).toEqual([attempt]);
    await expect(executionApi.receipt(requests.list(view)[0], signal)).rejects.toMatchObject({ status: 404 });
    expect(requests.stop(attempt, view)).toBe(false);
    requests.checked(attempt, view, Date.now());
    expect(requests.stop(attempt, view)).toBe(false);
    expect(requests.list({ ...view, userId: uuid() })).toEqual([]);
    expect(requests.list({ ...view, companyId: uuid() })).toEqual([]);
    expect(requests.list({ ...view, viewerRevision: "c".repeat(64) })).toEqual([]);
    await expect(executionApi.receipt(requests.list(view)[0], signal)).resolves.toEqual({ id });
    requests.settle(attempt);
    expect(requests.list(view)).toEqual([]);
    expect(post.mock.calls).toEqual(["commands", "receipt", "receipt"].map(path => [
      `/companies/${view.companyId}/execution/${path}`, execute(view), {
        signal, headers: {
          "X-Coordination-User-Id": view.userId, "X-Coordination-Revision": view.viewerRevision,
          "Idempotency-Key": attempt.key,
        },
      },
    ]));
  });

  it("allows explicit cancellation during a missing execution receipt and keeps the original key", () => {
    const view = card();
    const requests = new ExecutionRequests();
    const attempt = requests.begin(view, execute(view))!;
    const pending: ExecutionCard = { ...view, actions: ["cancel"], blockers: ["pending"] };
    const { issueId, expectedVersion, effectId, effectVersion } = execute(view);
    const cancel: ExecutionCommand = { action: "cancel", issueId, expectedVersion, effectId, effectVersion };
    const cancellation = requests.begin(pending, cancel)!;
    expect(requests.list(view)).toEqual([attempt, cancellation]);
    expect(requests.begin(pending, cancel)).toBeUndefined();
    requests.settle(cancellation);
    expect(requests.list(view)).toEqual([attempt]);
    const cancelled: ExecutionCard = { ...view, actions: [], effect: { ...view.effect!, status: "cancelled" } };
    requests.checked(attempt, cancelled, Date.now());
    expect(requests.stop(attempt, cancelled)).toBe(true);
    expect(requests.waitingCount).toBe(0);
    expect(requests.list(cancelled)[0]).toBe(attempt);
    expect(requests.begin(view, execute(view))).toBeUndefined();
    expect(requests.prune("f".repeat(64))).toBe(0);
    expect(requests.list(cancelled)).toEqual([]);
  });

  it("guards in-app exits with unresolved keys, including stopped waits, but permits workspace tabs", () => {
    const here = new URL("https://example.invalid/ACME/coordination?issueId=1");
    const away = new URL("/ACME/costs", here);
    const confirm = vi.fn(() => false);
    const requests = new ExecutionRequests();
    const view = card();
    const attempt = requests.begin(view, execute(view))!;
    expect(requests.confirmLeave(here, new URL("?section=usage", here), confirm)).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    expect(requests.confirmLeave(here, away, confirm)).toBe(false);
    const cancelled: ExecutionCard = { ...view, effect: { ...view.effect!, status: "cancelled" } };
    requests.checked(attempt, cancelled, Date.now());
    expect(requests.stop(attempt, cancelled)).toBe(true);
    expect(requests.confirmLeave(here, away, confirm)).toBe(false);
    expect(requests.list(view)[0]).toBe(attempt);
    requests.reconcile({
      userId: view.userId, viewerRevision: view.viewerRevision, roles: ["employee", "owner"],
      cards: [{ issueId: view.issueId, managementOnly: false, executorUserId: uuid(), reviewerUserId: view.userId }],
    });
    expect(requests.confirmLeave(here, away, confirm)).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(requests.list(view)).toEqual([]);
  });

  it("requires a post-expiry lookup and a fresh unused original grant before dismissing an execution", () => {
    vi.useFakeTimers();
    try {
      const view = card();
      const requests = new ExecutionRequests();
      const attempt = requests.begin(view, execute(view))!;
      const early = Date.now();
      vi.setSystemTime(Date.parse(future) + 1);
      const expired: ExecutionCard = { ...view, actions: [], effect: { ...view.effect!, status: "expired" } };
      requests.checked(attempt, expired, early);
      expect(requests.stop(attempt, expired)).toBe(false);
      for (const change of [
        { blockers: ["pending"] }, { blockers: ["unknown"] }, { effect: null }, { expectedVersion: 3 },
        { effect: { ...expired.effect!, id: uuid() } }, { effect: { ...expired.effect!, invocationId: uuid() } },
        { effect: { ...expired.effect!, settlement: "held" } }, { effect: { ...expired.effect!, status: "running" } },
      ] satisfies Partial<ExecutionCard>[]) {
        requests.checked(attempt, { ...expired, ...change }, Date.now());
        expect(requests.stop(attempt, expired)).toBe(false);
      }
      requests.checked(attempt, expired, Date.now());
      expect(requests.stop(attempt, { ...expired, blockers: ["unknown"] })).toBe(false);
      expect(requests.stop(attempt, expired)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects stale targets, arbitrary request fields, expired access and unconfirmed effects", () => {
    const requests = new ExecutionRequests();
    const view = card();
    const input = execute(view);
    for (const changed of [
      { issueId: uuid() }, { expectedVersion: 1 }, { effectVersion: 1 }, { effectId: uuid() },
      { digest: "c".repeat(64) }, { prompt: "unexpected" }, { maxUnits: "0" },
    ]) expect(requests.begin(view, { ...input, ...changed })).toBeUndefined();
    expect(requests.begin({ ...view, actions: [] }, input)).toBeUndefined();
    expect(requests.begin({ ...view, blockers: ["disabled"] }, input)).toBeUndefined();
    expect(requests.begin({ ...view, effect: { ...view.effect!, invocationId: uuid() } }, input)).toBeUndefined();
    expect(requests.begin({ ...view, accessExpiresAt: past }, input)).toBeUndefined();
    expect(requests.begin({ ...view, effect: { ...view.effect!, expiresAt: past } }, input)).toBeUndefined();
    expect(requests.begin({ ...view, effect: { ...view.effect!, status: "unknown" } }, input)).toBeUndefined();
    expect(requests.begin(view, input)).toBeDefined();
    expect(requests.prune("e".repeat(64))).toBe(0);
    expect(requests.list(view)).toEqual([]);
  });

  it("drops pending input at revocation, including while its panel is closed", () => {
    const view = card();
    const requests = new ExecutionRequests();
    const original = requests.begin(view, execute(view));
    const task = { issueId: view.issueId, managementOnly: false, executorUserId: view.userId, reviewerUserId: uuid() };
    const board = { userId: view.userId, viewerRevision: view.viewerRevision, roles: ["employee" as const] };
    let reads = 0;
    const cards = Array.from({ length: 1_000 }, (_, i) => ({
      ...task,
      get issueId() {
        if (++reads > 1_000) throw new Error("Repeated task scan");
        return i === 999 ? view.issueId : String(i);
      },
    }));
    requests.reconcile({ ...board, cards });
    expect(reads).toBe(1_000);
    expect(requests.list(view)).toEqual([original]);
    requests.reconcile({ ...board, cards: [{ ...task, executorUserId: uuid() }] });
    expect(requests.list(view)).toEqual([]);
    expect(requests.begin(view, execute(view))).toBeDefined();
    requests.reconcile({ ...board, cards: [] });
    expect(requests.list(view)).toEqual([]);
  });

  it("expires access across long browser timer intervals and cancels superseded checks", () => {
    vi.useFakeTimers();
    try {
      const deadline = Date.now() + 2_147_483_648;
      const fire = vi.fn();
      const cancel = scheduleExecutionDeadline(deadline, fire);
      cancel();
      scheduleExecutionDeadline(deadline, fire);
      vi.advanceTimersByTime(2_147_483_647);
      expect(fire).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(fire).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  function budgetBoard(): ExecutionBoard {
    const companyId = uuid();
    const option = { scope: "company" as const, scopeId: companyId, label: "company" };
    return {
      companyId, userId: uuid(), viewerRevision: "a".repeat(64), accessExpiresAt: null,
      canManage: true, blockers: [], asOf: new Date().toISOString(), ledgerTruncated: false, budgetOptions: [option], seatOptions: [],
      subscription: { version: 1, plan: "p", status: "active", validFrom: past, expiresAt: future,
        memberLimit: 1, memberCount: 1, agentLimit: 0, agentCount: 0 },
      members: [], wallet: null, budgets: [], ledger: [],
    };
  }

  it.each([429, 503, 0])("keeps a budget lookup after %i and 404 without freezing unrelated scopes", async status => {
    const board = budgetBoard();
    const another = { scope: "task" as const, scopeId: uuid(), label: "task" };
    board.budgetOptions.push(another);
    const command: ExecutionCommand = {
      action: "setBudget", scope: "company", scopeId: board.companyId, expectedVersion: 0, limitUnits: "123",
    };
    const requests = new ExecutionRequests();
    const attempt = requests.begin(board, command)!;
    const post = vi.mocked(api.post).mockClear()
      .mockRejectedValueOnce(status ? new ApiError("busy", status, null) : new TypeError("offline"))
      .mockRejectedValueOnce(new ApiError("missing", 404, null))
      .mockResolvedValueOnce({ id: uuid() });
    await expect(executionApi.command(attempt, signal)).rejects.toThrow();
    await expect(executionApi.receipt(attempt, signal)).rejects.toMatchObject({ status: 404 });
    expect(requests.stop(attempt, board)).toBe(false);
    const changed = { ...command, limitUnits: "124" };
    expect(requests.begin(board, changed)).toBeUndefined();
    const other = requests.begin(board, { ...command, scope: another.scope, scopeId: another.scopeId })!;
    expect(requests.waitingCount).toBe(2);
    requests.checked(attempt, { ...board, canManage: false }, Date.now());
    expect(requests.stop(attempt, board)).toBe(false);
    requests.checked(attempt, { ...board }, Date.now());
    expect(requests.stop(other, board)).toBe(false);
    expect(requests.stop(attempt, board)).toBe(true);
    expect(requests.waitingCount).toBe(1);
    expect(requests.begin(board, command)).toBeUndefined();
    expect(requests.begin(board, changed)).toBeDefined();
    await executionApi.receipt(requests.list(board)[0], signal);
    expect(post.mock.calls.map(([url]) => url.split("/").at(-1))).toEqual(["commands", "receipt", "receipt"]);
    expect(post.mock.calls[2]).toEqual(post.mock.calls[1]);
    requests.refreshAccess({ ...board, budgetOptions: [another], accessExpiresAt: future });
    expect(requests.list(board)).toEqual([other]);
    expect(requests.nextExpiry()).toBe(Date.parse(future));
    requests.revoke(null);
    expect(requests.list(board)).toEqual([]);
  });

  it("checks owner scope and budget version, preserving micro-points above Number.MAX_SAFE_INTEGER", async () => {
    const board = budgetBoard();
    const { companyId } = board;
    vi.mocked(requestResponse).mockResolvedValueOnce(Response.json(board));
    expect(await executionApi.board(board, signal)).toEqual(board);
    const input: ExecutionCommand = {
      action: "setBudget", scope: "company", scopeId: companyId, expectedVersion: 0, limitUnits: "9223372036854775807",
    };
    const requests = new ExecutionRequests();
    expect(requests.begin({ ...board, canManage: false }, input)).toBeUndefined();
    expect(requests.begin({ ...board, budgetOptions: [] }, input)).toBeUndefined();
    expect(requests.begin(board, { ...input, expectedVersion: 1 })).toBeUndefined();
    const request = requests.begin(board, input)!;
    expect(request.input).toEqual(input);
    expect(executionPoints(input.limitUnits)).toBe("9,223,372,036,854.775807 点");
    expect(executionPoints("1")).toBe("0.000001 点");
    expect(executionPoints("1000000")).toBe("1 点");
    vi.mocked(api.post).mockResolvedValueOnce({ board: { ...board, companyId: uuid() }, receipt: { id: uuid(), replayed: true } });
    await expect(executionApi.command(request, signal)).rejects.toMatchObject({ status: 401 });
    requests.revoke(null);
    expect(requests.list(board)).toEqual([]);
  });
});
