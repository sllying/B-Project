import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { coordinationCards, executionReceipts, type Db } from "@paperclipai/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../errors.js";
import { privateCompanyRoute, secretSensitiveRouteFamily } from "../middleware/http-log-policy.js";
import { executionRoutes } from "../routes/execution.js";
import { viewerRevision, type CoordinationContext } from "../services/coordination/context.js";
import { previewDeadline } from "../services/execution/action-policy.js";
import { parseRequest } from "../services/execution/context.js";
import { executionService } from "../services/execution/index.js";
import { requestIdentity } from "../services/execution/receipts.js";

const hooks = vi.hoisted(() => ({
  route: vi.fn<(path: string, handler: (req: unknown, res: unknown) => Promise<void>) => void>(),
  enabled: vi.fn(), prepare: vi.fn(), dispatch: vi.fn(), wallet: vi.fn(), limits: vi.fn(),
  budget: vi.fn(), replayBudget: vi.fn(), detail: vi.fn(),
}));
// Capture the registered handlers directly. No listener or HTTP client is
// needed to exercise the real board, company and personal-session guards.
vi.mock("express", () => ({ Router: () => ({ use: vi.fn(), get: hooks.route, post: hooks.route }) }));
vi.mock("../middleware/logger.js", () => ({ logger: { warn: vi.fn() } }));
vi.mock("../services/settings-visibility.js", () => ({ getHiddenSettings: () => new Set() }));
vi.mock("../services/execution/action.js", () => ({
  prepareExecution: hooks.prepare, executionDetail: hooks.detail,
}));
vi.mock("../services/execution/budget.js", () => ({
  readExecutionLimits: hooks.limits, setExecutionBudget: hooks.budget, assertExecutionBudgetReplay: hooks.replayBudget,
}));
vi.mock("../services/execution/decision.js", () => ({ executionEnabled: hooks.enabled }));
vi.mock("../services/execution/wallet.js", () => ({ readExecutionWallet: hooks.wallet }));
vi.mock("../services/authorization.js", () => ({
  authorizationService: () => ({ decide: async () => ({ allowed: true }) }),
  issuePrivacyMode: () => "enforce", issueReadSqlCondition: () => undefined,
}));
vi.mock("../services/activity-log.js", () => ({ publishActivity: vi.fn() }));
vi.mock("../services/budget-tracing.js", () => ({
  withBudgetSpan: (_name: string, run: () => Promise<unknown>) => run(),
}));

const companyId = "10000000-0000-4000-8000-000000000001";
const issueId = "20000000-0000-4000-8000-000000000002";
const effectId = "30000000-0000-4000-8000-000000000003";
const generation = "40000000-0000-4000-8000-000000000004";
const actor = { companyId, userId: "worker", sessionId: "session" };
const revision = viewerRevision(actor, generation);
const command = { action: "execute", issueId, expectedVersion: 3, effectId, effectVersion: 2, digest: "a".repeat(64) };
const budget = { action: "setBudget", expectedVersion: 0, scope: "company", scopeId: companyId, limitUnits: "9007199254740993" };
const key = "test-key";
const request = parseRequest(command, key);
const asOf = new Date(2000).toISOString();

// Exercise the actual P1 session, membership and grant reads, P2 card checks
// and receipt SQL. The proxy uses no server, user data or model credentials.
function database() {
  const state = {
    role: "operator", version: 3, executor: actor.userId, reviewer: "reviewer", depth: 0, grant: true, session: true,
    receipt: undefined as Record<string, unknown> | undefined, now: 2000, generation,
    transaction: 0, onCompanyLock: undefined as (() => void) | undefined,
    receiptReadError: undefined as Error | undefined,
  };
  const queries: { sql: string; params: unknown[]; transaction: number }[] = [];
  const columns = Object.keys(getTableColumns(executionReceipts));
  const tx = drizzle(async (sql, params) => {
    queries.push({ sql, params, transaction: state.transaction });
    if (sql.startsWith("set local lock_timeout")) return { rows: [] };
    if (sql.includes('from "companies"') && sql.includes("for no key update")) {
      state.onCompanyLock?.();
      return { rows: [[companyId]] };
    }
    if (sql.includes("from pg_roles")) return { rows: [{ role: "bproject_app", safe: true }] };
    if (sql.includes('from "session"')) {
      const field = sql.startsWith('select "expires_at"') ? new Date(5000).toISOString() : actor.sessionId;
      return { rows: state.session ? [[field]] : [] };
    }
    if (sql.includes("pg_advisory_xact_lock") || sql.includes("set_config('bproject.session_id'")) return { rows: [] };
    if (sql.includes('from "issues"')) return { rows: [sql.includes('"status_version"')
      ? [null, null, null, 0, null, 1, asOf]
      : [issueId, companyId, null, null, "todo", "company", null, null, null, null, null]] };
    if (sql.includes('from "quotes"')) {
      if (!sql.includes('left join "quote_grants"')) return { rows: [[issueId, companyId, "creator"]] };
      return { rows: state.grant ? [[actor.userId, ["read"], new Date(3000).toISOString()]] : [] };
    }
    if (sql.includes('from "company_memberships"')) {
      return { rows: [[sql.includes('"quote_access_generation"') ? state.generation : state.role]] };
    }
    if (sql.includes("extract(epoch from clock_timestamp())")) return { rows: [{ ms: String(state.now) }] };
    if (sql.includes('from "coordination"."cards"')) {
      const row: Record<string, unknown> = {
        companyId, issueId, version: state.version, executorUserId: state.executor,
        generations: { [actor.userId]: state.generation },
        spec: { executorUserId: state.executor, reviewerUserId: state.reviewer, audienceUserIds: [actor.userId] },
      };
      return { rows: [Object.keys(getTableColumns(coordinationCards)).map((k) => row[k] ?? null)] };
    }
    if (sql.includes('from "metering"."receipts"')) {
      if (state.receiptReadError) throw state.receiptReadError;
      return { rows: state.receipt && state.receipt.idempotencyKey === params[2]
        ? [columns.map((k) => state.receipt?.[k] ?? null)] : [] };
    }
    if (sql.includes('insert into "metering"."receipts"')) {
      // createdAt is clock_timestamp(), the other fields are bound parameters.
      state.receipt = Object.fromEntries(columns.filter(k => k !== "createdAt").map((k, i) => [k, params[i]]));
      return { rows: [[state.receipt.id]] };
    }
    throw new Error("Unexpected query " + sql);
  });
  const db = Object.assign(tx, {
    async transaction(run: (conn: unknown) => Promise<unknown>) {
      const initial = state.receipt;
      if (!state.depth) state.transaction++;
      state.depth++;
      try { return await run(tx); }
      catch (error) { state.receipt = initial; throw error; }
      finally { state.depth--; }
    },
  }) as unknown as Db;
  return { state, queries, service: executionService(db) };
}

beforeEach(() => {
  vi.resetAllMocks();
  hooks.enabled.mockReturnValue(true);
  hooks.prepare.mockResolvedValue({ targetId: effectId, version: 3, afterCommit: hooks.dispatch });
  hooks.limits.mockResolvedValue({
    subscription: null, budgets: [], budgetOptions: [], seatOptions: [], members: [], blockers: ["subscription"],
  });
  hooks.wallet.mockResolvedValue({ asOf, wallet: null, ledger: [], ledgerTruncated: false, blockers: ["wallet"] });
});

describe("private paid suggestion API", () => {
  it("requires a real, matching board session at each route before opening any transaction", async () => {
    const transaction = vi.fn();
    executionRoutes({ transaction } as unknown as Db);
    const session = { ...actor, type: "board", source: "session", companyIds: [companyId] };
    const params = { companyId, issueId };
    expect(hooks.route).toHaveBeenCalledTimes(4);
    for (const [path, handle] of hooks.route.mock.calls) {
      const call = (identity: unknown, user = actor.userId) => handle({
        params, actor: identity, get: (name: string) => name === "X-Coordination-User-Id" ? user : undefined,
      }, {});
      await expect(call({ type: "none" })).rejects.toMatchObject({ status: 401 });
      for (const denied of [
        { source: "board_key" }, { source: "mcp_oauth" }, { type: "agent" }, { source: "local_implicit" },
        { isInstanceAdmin: true, companyIds: [] }, { sessionId: undefined }, { onBehalfOfUserId: "other" },
        { runId: "run" }, { identityContextId: "delegated" },
      ]) await expect(call({ ...session, ...denied })).rejects.toMatchObject({ status: 404 });
      await expect(call(session, "other")).rejects.toMatchObject({ status: 412 });
      if (/\/(commands|receipt)$/.test(path)) await expect(call(session)).rejects.toMatchObject({ status: 412 });
    }
    expect(transaction).not.toHaveBeenCalled();
  });

  it("binds the key to actor and company and forbids untrusted routing, payment and operator inputs", () => {
    const identity = requestIdentity(actor, request);
    expect(identity.idempotencyKey).not.toEqual(requestIdentity({ ...actor, userId: "other" }, request).idempotencyKey);
    expect(identity.idempotencyKey).not.toEqual(requestIdentity({ ...actor, companyId: issueId }, request).idempotencyKey);
    expect(requestIdentity(actor, parseRequest({ ...command, expectedVersion: 4 }, key)).requestHash)
      .not.toEqual(identity.requestHash);
    for (const extra of [{ rate: 1 }, { free: true }, { input: {} }, { route: "external" }, { action: "grant" }]) {
      expect(() => parseRequest({ ...command, ...extra }, key)).toThrow();
    }
    expect(() => parseRequest(command, "bad key")).toThrow();
  });

  it("commits once before dispatch, returns a fresh authorized projection and replays without dispatch", async () => {
    const { state, service, queries } = database();
    hooks.dispatch.mockImplementation(() => {
      expect(state.depth).toBe(0);
      expect(state.receipt?.targetId).toBe(effectId);
    });
    const first = await service.command(actor, revision, command, key);
    expect(first.receipt).toEqual({ id: state.receipt?.id, replayed: false });
    expect(first.board.accessExpiresAt).toBe(new Date(3000).toISOString());
    expect(queries.find(q => q.sql.includes("pg_advisory_xact_lock"))?.params).toEqual([state.receipt?.idempotencyKey]);
    expect(JSON.stringify(queries)).not.toContain(key);
    expect(JSON.stringify(queries)).not.toContain(command.digest);
    state.version++;
    hooks.enabled.mockReturnValue(false);
    const replay = await service.command(actor, revision, command, key);
    expect(replay.receipt).toEqual({ id: first.receipt.id, replayed: true });
    expect(replay.board.blockers).toContain("disabled");
    await expect(service.command(actor, revision, { ...command, effectVersion: 3 }, key)).rejects.toMatchObject({ status: 409 });
    await expect(service.command(actor, revision, command, "new")).rejects.toMatchObject({ status: 412 });
    expect(hooks.prepare).toHaveBeenCalledTimes(1);
    expect(hooks.dispatch).toHaveBeenCalledTimes(1);
  });

  it("treats a lost response as unresolved and keeps lookup strictly read only", async () => {
    const { service, queries, state } = database();
    hooks.dispatch.mockRejectedValue(new Error("provider detail"));
    await expect(service.receipt(actor, revision, command, key)).rejects.toMatchObject({ status: 404 });
    expect(queries.every(q => !/insert into|advisory_xact_lock/.test(q.sql))).toBe(true);
    await expect(service.command(actor, revision, command, key)).rejects.toMatchObject({ status: 503 });
    queries.length = 0;
    expect(await service.receipt(actor, revision, command, key)).toEqual({ id: state.receipt?.id });
    await expect(service.receipt(actor, revision, { ...command, digest: "b".repeat(64) }, key))
      .rejects.toMatchObject({ status: 409 });
    expect(queries.every(q => !/insert into|advisory_xact_lock|for update/.test(q.sql))).toBe(true);
    await service.command(actor, revision, command, key);
    expect(hooks.dispatch).toHaveBeenCalledTimes(1);
  });

  it.each(["55P03", "40001", "40P01"])("keeps the original receipt after a post-commit %s", async (code) => {
    const { state, service, queries } = database();
    hooks.dispatch.mockImplementationOnce(() => {
      state.receiptReadError = Object.assign(new Error("private query"), { code });
    });
    await expect(service.command(actor, revision, command, key)).rejects.toMatchObject({ status: 503 });
    expect(state.receipt?.id).toBeDefined();
    state.receiptReadError = undefined;
    queries.length = 0;
    expect(await service.receipt(actor, revision, command, key)).toEqual({ id: state.receipt?.id });
    expect(queries.every(q => !/insert into|advisory_xact_lock|for update/.test(q.sql))).toBe(true);
    expect(hooks.prepare).toHaveBeenCalledOnce();
    expect(hooks.dispatch).toHaveBeenCalledOnce();
  });

  it.each([
    new HttpError(409, "private conflict"),
    Object.assign(new HttpError(503, "private accounting failure"), { code: "40001" }),
    new Error("private projection failure"),
  ])("returns a clean 503 when the committed budget cannot be projected (case %#)", async (error) => {
    const { state, service } = database();
    state.role = "owner";
    hooks.budget.mockResolvedValue({ targetId: effectId, version: 1 });
    hooks.wallet.mockRejectedValueOnce(error);
    await expect(service.command(actor, revision, budget, key)).rejects.toMatchObject({
      status: 503, message: "请先核对原操作",
    });
    expect(await service.receipt(actor, revision, budget, key)).toEqual({ id: state.receipt?.id });
    expect(hooks.budget).toHaveBeenCalledOnce();
    expect(hooks.dispatch).not.toHaveBeenCalled();
  });

  it("hides the committed result when the viewer generation changes during dispatch", async () => {
    const { state, service } = database();
    hooks.dispatch.mockImplementationOnce(() => { state.generation = issueId; });
    await expect(service.command(actor, revision, command, key)).rejects.toMatchObject({ status: 412 });
    expect(state.receipt?.id).toBeDefined();
    expect(hooks.limits).not.toHaveBeenCalled();
  });

  it("keeps database access denials private during the post-commit receipt check", async () => {
    const { state, service } = database();
    hooks.dispatch.mockImplementationOnce(() => {
      state.receiptReadError = Object.assign(new Error("private denial"), { code: "42501" });
    });
    await expect(service.command(actor, revision, command, key)).rejects.toMatchObject({ status: 404 });
    expect(hooks.limits).not.toHaveBeenCalled();
    expect(state.receipt?.id).toBeDefined();
  });

  it("preserves the key if final response validation fails on a committed replay", async () => {
    const { service } = database();
    const original = await service.command(actor, revision, command, key);
    hooks.limits.mockResolvedValueOnce({ blockers: ["invalid"] });
    await expect(service.command(actor, revision, command, key)).rejects.toMatchObject({ status: 503 });
    expect(await service.receipt(actor, revision, command, key)).toEqual({ id: original.receipt.id });
    expect(hooks.dispatch).toHaveBeenCalledOnce();
    expect(hooks.prepare).toHaveBeenCalledOnce();
  });

  it("bounds new authorizations by the locked session even for an owner", async () => {
    const { state, service } = database();
    state.role = "owner";
    const authorize = {
      action: "authorize", issueId, expectedVersion: 3, digest: command.digest, expiresAt: new Date(5001).toISOString(),
    };
    hooks.prepare.mockImplementationOnce(async (_db, ctx: CoordinationContext) => {
      previewDeadline(await ctx.now(), ctx.accessExpiresAt ? [new Date(ctx.accessExpiresAt)] : [], authorize.expiresAt);
      return { targetId: effectId, version: 1 };
    });
    await expect(service.command(actor, revision, authorize, key)).rejects.toMatchObject({ status: 409 });
    expect(hooks.prepare).toHaveBeenCalledOnce();
    expect(state.receipt).toBeUndefined();
  });

  it("rolls back before dispatch on expiry and hides receipts after handover, role or grant changes", async () => {
    const { service, state } = database();
    hooks.prepare.mockImplementationOnce(() => {
      state.now = 3000;
      return { targetId: effectId, version: 3, afterCommit: hooks.dispatch };
    });
    await expect(service.command(actor, revision, command, key)).rejects.toMatchObject({ status: 404 });
    expect(state.receipt).toBeUndefined();
    expect(hooks.dispatch).not.toHaveBeenCalled();
    state.now = 2000;
    hooks.dispatch.mockImplementation(() => { state.grant = false; });
    await expect(service.command(actor, revision, command, key)).rejects.toMatchObject({ status: 404 });
    expect(state.receipt).toBeDefined();
    state.grant = true;
    state.executor = "replacement";
    state.role = "admin";
    await expect(service.receipt(actor, revision, command, key)).rejects.toMatchObject({ status: 404 });
    state.executor = actor.userId;
    state.generation = issueId;
    await expect(service.receipt(actor, revision, command, key)).rejects.toMatchObject({ status: 412 });
    await expect(service.receipt(actor, viewerRevision(actor, issueId), command, key)).rejects.toMatchObject({ status: 404 });
    expect(hooks.dispatch).toHaveBeenCalledTimes(1);
  });

  it("checks the owner before the bounded native company lock and rechecks under it", async () => {
    const { service, state, queries } = database();
    state.role = "admin";
    await expect(service.command(actor, revision, budget, key)).rejects.toMatchObject({ status: 404 });
    state.role = "owner";
    await expect(service.command(actor, "stale", budget, key)).rejects.toMatchObject({ status: 412 });
    state.session = false;
    await expect(service.command(actor, revision, budget, key)).rejects.toMatchObject({ status: 404 });
    expect(queries.some(q => q.sql.includes("for no key update"))).toBe(false);
    queries.length = 0;
    state.session = true;
    state.onCompanyLock = () => { state.role = "operator"; };
    await expect(service.command(actor, revision, budget, key)).rejects.toMatchObject({ status: 404 });
    const lock = queries.findIndex(q => q.sql.includes("for no key update"));
    const timeout = queries.findIndex(q => q.sql.includes("set local lock_timeout = '5s'"));
    expect(timeout).toBeGreaterThan(0);
    expect(timeout).toBeLessThan(lock);
    expect(queries[timeout].transaction).toBe(queries[lock].transaction);
    const memberships = queries.filter(q => q.sql.includes('from "company_memberships"') && q.sql.includes("for share"));
    expect(memberships[0].transaction).toBeLessThan(queries[lock].transaction);
    expect(memberships[1].transaction).toBe(queries[lock].transaction);
    expect(hooks.budget).not.toHaveBeenCalled();
    expect(state.receipt).toBeUndefined();
  });

  it("keeps finance and payment approval owner-only while a disabled route still permits inquiries", async () => {
    const { service, state } = database();
    hooks.enabled.mockReturnValue(false);
    state.role = "admin";
    await expect(service.command(actor, revision, budget, key)).rejects.toMatchObject({ status: 404 });
    await expect(service.command(actor, revision, { ...command, action: "approve" }, key)).rejects.toMatchObject({ status: 404 });
    await expect(service.command(actor, revision, command, key)).rejects.toMatchObject({ status: 409 });
    expect(hooks.prepare).not.toHaveBeenCalled();
    expect(await service.board(actor)).toMatchObject({
      accessExpiresAt: new Date(5000).toISOString(), canManage: false, wallet: null,
      ledger: [], members: [], budgets: [], seatOptions: [],
    });
    expect(hooks.wallet).not.toHaveBeenCalled();
    state.role = "owner";
    hooks.budget.mockResolvedValue({ targetId: effectId, version: 1 });
    const result = await service.command(actor, revision, budget, key);
    expect(result.board.canManage).toBe(true);
    expect(hooks.budget).toHaveBeenCalledWith(expect.anything(), budget, result.receipt.id);
    expect(hooks.replayBudget).toHaveBeenCalledWith(expect.anything(), effectId);
    state.role = "operator";
    await expect(service.receipt(actor, revision, budget, key)).rejects.toMatchObject({ status: 404 });
  });

  it("denies a private card to another owner and allows a designated reviewer to return a candidate offline", async () => {
    const { state, service } = database();
    const review = { action: "review", issueId, expectedVersion: 3, effectId, effectVersion: 2, decision: "return" };
    hooks.enabled.mockReturnValue(false);
    state.role = "owner";
    state.executor = state.reviewer;
    await expect(service.command(actor, revision, review, key)).rejects.toMatchObject({ status: 404 });
    state.reviewer = actor.userId;
    state.role = "operator";
    await expect(service.command(actor, revision, command, key)).rejects.toMatchObject({ status: 404 });
    hooks.prepare.mockResolvedValue({ targetId: effectId, version: 3 });
    const { receipt } = await service.command(actor, revision, review, key);
    expect(receipt.id).toBe(state.receipt?.id);
    expect(hooks.prepare).toHaveBeenCalledTimes(1);
    expect(hooks.dispatch).not.toHaveBeenCalled();
  });

  it("rejects a mismatched effect before commit even if the internal handler supplies a callback", async () => {
    const { state, service } = database();
    hooks.prepare.mockResolvedValue({ targetId: companyId, version: 3, afterCommit: hooks.dispatch });
    await expect(service.command(actor, revision, command, key)).rejects.toMatchObject({ status: 404 });
    expect(hooks.dispatch).not.toHaveBeenCalled();
    expect(state.receipt).toBeUndefined();
  });

  it("validates the final response and denies stale sessions", async () => {
    const { service, state } = database();
    hooks.detail.mockResolvedValue({
      companyId, userId: actor.userId, viewerRevision: revision, accessExpiresAt: null, issueId,
      expectedVersion: 3, remainingUnits: null, blockers: ["disabled"], actions: [], preview: null, effect: null,
      unapprovedField: "private",
    });
    await expect(service.detail(actor, issueId)).rejects.toThrow();
    state.session = false;
    await expect(service.board(actor)).rejects.toMatchObject({ status: 404 });
  });

  it("protects the full namespace before parsing, including malformed and encoded URLs", () => {
    for (const path of ["/api/companies/c/execution", "https://host.invalid/API/COMPANIES/%ZZ/%2565xecution%2F%XX?secret"]) {
      expect(privateCompanyRoute(path)).toBe("execution");
      expect(secretSensitiveRouteFamily("DELETE", path)).toBe("execution");
    }
    expect(privateCompanyRoute("/api/companies/c/execution-other")).toBeNull();
  });
});
