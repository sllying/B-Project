import { createHash } from "node:crypto";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { coordinationCards, executionEffects, executionRates, type Db } from "@paperclipai/db";
import { DECISION_MODELS, executionCardSchema, type ExecutionCommand } from "@paperclipai/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError, notFound } from "../errors.js";
import { viewerRevision, type CoordinationContext } from "../services/coordination/context.js";
import { executionDetail, prepareExecution } from "../services/execution/action.js";
import { executionActions, previewDeadline, replaceable, semanticKey, type Effect } from "../services/execution/action-policy.js";
import type { ExecutionDecisionOptions } from "../services/execution/decision.js";

const hooks = vi.hoisted(() => ({
  enabled: vi.fn(), route: vi.fn(), available: vi.fn(), dispatch: vi.fn(), limits: vi.fn(), hold: vi.fn(),
  current: vi.fn(), checkInputs: vi.fn(), checkIssue: vi.fn(),
}));
vi.mock("../services/coordination/access.js", () => ({ withCoordination: hooks.current }));
vi.mock("../services/coordination/bindings.js", () => ({ requireBinding: vi.fn() }));
vi.mock("../services/coordination/plan-delivery.js", () => ({ checkInputs: hooks.checkInputs }));
vi.mock("../services/coordination/responsibility-read.js", () => ({ assertNoPendingConflict: vi.fn() }));
vi.mock("../services/quote-access.js", () => ({ checkIssue: hooks.checkIssue }));
vi.mock("../services/agent-invokability.js", () => ({ isManualOnly: vi.fn() }));
vi.mock("../services/execution/budget.js", () => ({
  resolveExecutionBudgetScopes: hooks.limits, readExecutionTaskRemaining: async () => "0",
}));
vi.mock("../services/execution/wallet.js", () => ({ holdExecutionCredits: hooks.hold }));
vi.mock("../services/execution/decision.js", async (original) => ({
  ...await original<typeof import("../services/execution/decision.js")>(), executionEnabled: hooks.enabled,
}));
vi.mock("../services/decision-models.js", () => ({ decisionModelService: () => ({
  executionRoute: hooks.route, executionBudgetAvailable: hooks.available, executeCard: hooks.dispatch,
}) }));

const id = (n: number) => "10000000-0000-4000-8000-" + n.toString().padStart(12, "0");
const companyId = id(1), issueId = id(2), effectId = id(3), invocationId = id(4);
const actor = { companyId, userId: "worker", sessionId: "employee-session" };
const payer = { companyId, userId: "owner", sessionId: "owner-session" };
const reviewer = { companyId, userId: "reviewer", sessionId: "reviewer-session" };
const route = { connectionId: id(5), grantId: id(6), provider: "openai" as const, model: DECISION_MODELS.openai.id, revision: "a" };
const start = new Date("2026-01-01T00:00:00.000Z");
const later = (seconds: number) => new Date(+start + seconds * 1000);
const rate = {
  ...route, id: id(7), operationId: id(8), companyId, version: 3, enabled: true,
  validFrom: start, expiresAt: later(3600), recipient: "recipient", processingLocation: "region",
  reconciliationSeconds: 100, maxCostCents: "1.0000000",
  pricing: { usage: "decision_totals", rounding: "ceil", inputUnitsPerMillion: "1000000", outputUnitsPerMillion: "2000000",
    estimatedInputTokens: 10, estimatedOutputTokens: 20, maxInputTokens: 20, maxOutputTokens: 40 },
};
const issue = { id: issueId, companyId, projectId: id(9), status: "todo", statusVersion: 1 };
const target = { issueId, expectedVersion: 4, effectId };
const candidate = { risk: "medium", nextStep: "check_inputs" } as const;

beforeEach(() => {
  vi.resetAllMocks();
  hooks.enabled.mockReturnValue(true);
  hooks.route.mockResolvedValue(route);
  hooks.available.mockResolvedValue(true);
  hooks.limits.mockResolvedValue({
    subscriptionId: id(10), subscriptionVersion: 1, subscriptionExpiresAt: later(1200), blockers: [],
    budgetScopes: [{ scope: "task", scopeId: issueId }],
    initiatorDepartmentId: id(9), executorDepartmentId: id(9), costDepartmentId: id(9),
  });
});

// In-memory Drizzle proxy, no provider, PG instance or credentials. Capture
// the effect transitions rather than mocking the command or admission hook.
function scenario() {
  const members = {
    worker: { userId: actor.userId, generation: id(11), role: "operator" },
    owner: { userId: payer.userId, generation: id(12), role: "owner" },
    reviewer: { userId: reviewer.userId, generation: id(15), role: "operator" },
  };
  const card = {
    companyId, id: id(13), issueId, goalId: id(14), version: 4, executorUserId: actor.userId, status: "waiting",
    generations: { worker: members.worker.generation, reviewer: members.reviewer.generation },
    updatedAt: start, followUps: [] as string[],
    spec: { executorUserId: actor.userId, reviewerUserId: reviewer.userId, ownerUserId: "lead",
      audienceUserIds: ["worker"], inputs: [{ lineId: "private", evidence: { source: "restricted" } }],
      nextCheckinAt: later(150).toISOString(), finalDeadlineAt: later(86400 * 3).toISOString() },
  };
  const state = { now: start, effect: undefined as Effect | undefined, card, session: true, members, rate: { ...rate } };
  const columns = getTableColumns(executionEffects);
  const fields = Object.keys(columns) as (keyof Effect)[];
  const proxy = drizzle(async (sql, params) => {
    const row = (keys: string[], record: Record<string, unknown>) => [keys.map(key => record[key] ?? null)];
    if (sql.includes('from "coordination"."cards"')) return { rows: row(Object.keys(getTableColumns(coordinationCards)), card) };
    if (sql.includes('from "goals"')) return { rows: [["active", start]] };
    if (sql.includes('from "quotes"') || sql.includes('from "metering"."subscriptions"') ||
        sql.includes('from "company_decision_models"')) return { rows: [] };
    if (sql.includes('from "session"')) {
      const signer = params[0] === actor.userId ? actor : payer;
      const input = String(params[1]) + JSON.stringify(signer.sessionId) + String(params[2]);
      return { rows: state.session && createHash("sha256").update(input).digest("hex") === params[3] ? [[later(7200)]] : [] };
    }
    if (sql.includes('from "metering"."rates"')) {
      return { rows: sql.includes('"version" >') || !hooks.enabled() ? [] : row(Object.keys(getTableColumns(executionRates)), state.rate) };
    }
    if (sql.includes('from "metering"."effects"')) return { rows: state.effect ? row(fields, state.effect) : [] };
    if (sql.startsWith('insert into "metering"."effects"')) {
      const values = sql.split(" values (")[1].split(")")[0].split(", ");
      const record = Object.fromEntries(fields.map((key, index) => {
        const value = params[Number(values[index].slice(1)) - 1];
        return [key, value == null ? null : columns[key].mapFromDriverValue(value)];
      }));
      state.effect = { ...record, id: effectId, version: 1, status: "requested", settlement: "none" } as Effect;
      return { rows: [[effectId, 1]] };
    }
    if (sql.startsWith('update "metering"."effects"') && state.effect) {
      for (const [, name, index] of sql.split(" where ")[0].matchAll(/"(\w+)" = \$(\d+)/g)) {
        const key = fields.find(k => columns[k].name === name)!;
        Object.assign(state.effect, { [key]: columns[key].mapFromDriverValue(params[Number(index) - 1]) });
      }
      return { rows: [[effectId, state.effect.version]] };
    }
    throw new Error("Unexpected query " + sql);
  });
  const db = proxy as unknown as Db;
  function context(user: typeof actor) {
    const member = members[user.userId as keyof typeof members];
    return {
      tx: proxy, ...member, member, companyId, issue: async () => issue,
      memberFor: async (name: keyof typeof members) => members[name],
      viewerRevision: viewerRevision(user, member.generation), now: async () => state.now,
      validUntil: vi.fn(), accessExpiresAt: null, fork: () => ({ ...context(user), accept: vi.fn() }),
    } as unknown as CoordinationContext;
  }
  hooks.current.mockImplementation(async (_tx, user, _revision, _write, run) => run(context(user)));
  hooks.dispatch.mockImplementation(async (_context, options: ExecutionDecisionOptions) => {
    await options.admit(db, { invocationId, route });
    return { status: "completed", invocationId };
  });
  const detail = async (user = actor) => executionCardSchema.parse(await executionDetail(db, context(user), user, issueId));
  const command = (user: typeof actor, cmd: Exclude<ExecutionCommand, { action: "setBudget" }>, receipt: number) =>
    prepareExecution(db, context(user), user, cmd, id(receipt));
  async function authorize() {
    const { preview } = await detail();
    const { digest, expiresAt } = preview!;
    await command(actor, { action: "authorize", issueId, expectedVersion: 4, digest, expiresAt }, 20);
    return digest;
  }
  async function approve() {
    const digest = await authorize();
    await command(payer, { action: "approve", ...target, effectVersion: 1, digest }, 21);
    return { action: "execute" as const, ...target, effectVersion: 2, digest };
  }
  return { state, detail, command, authorize, approve, db };
}

describe("bounded card suggestions", () => {
  it("reports actual missing configuration and never resolves a disabled route", async () => {
    hooks.enabled.mockReturnValue(false);
    expect(await scenario().detail()).toMatchObject({
      preview: null, actions: [], blockers: ["disabled", "subscription", "connection", "rate"],
    });
    expect(hooks.route).not.toHaveBeenCalled();
  });

  it.each([payer, reviewer])("shows the deployment gate to an authorized $userId without preparing an offer", async (user) => {
    const { detail } = scenario();
    hooks.enabled.mockReturnValue(false);
    expect(await detail(user)).toMatchObject({ preview: null, actions: [], blockers: ["disabled"] });
    hooks.enabled.mockReturnValue(true);
    expect(await detail(user)).toMatchObject({ preview: null, actions: [], blockers: ["permission"] });
    expect(hooks.route).not.toHaveBeenCalled();
    expect(hooks.limits).not.toHaveBeenCalled();
    expect(hooks.dispatch).not.toHaveBeenCalled();
  });

  it("keeps the deployment gate hidden from denied issue readers and ordinary card participants", async () => {
    const { detail, state } = scenario();
    hooks.enabled.mockReturnValue(false);
    hooks.checkIssue.mockRejectedValueOnce(notFound());
    await expect(detail(payer)).rejects.toMatchObject({ status: 404 });
    state.card.spec.reviewerUserId = "other";
    state.card.spec.audienceUserIds.push(reviewer.userId);
    await expect(detail(reviewer)).rejects.toMatchObject({ status: 404 });
    expect(hooks.enabled).not.toHaveBeenCalled();
  });

  it("does not substitute a different price, native limit or unresolved hold", async () => {
    const { detail, state } = scenario();
    hooks.route.mockResolvedValueOnce(null);
    expect(await detail()).toMatchObject({ preview: null, blockers: ["subscription", "connection"] });
    hooks.available.mockResolvedValueOnce(false);
    expect(await detail()).toMatchObject({ preview: null, blockers: ["native_budget"] });
    hooks.limits.mockResolvedValueOnce({ blockers: ["unknown"] });
    expect(await detail()).toMatchObject({ preview: null, actions: [], blockers: ["unknown"] });
    state.rate.enabled = false;
    expect(await detail()).toMatchObject({ preview: null, blockers: ["subscription", "rate"] });
    expect(hooks.dispatch).not.toHaveBeenCalled();
  });

  it("discloses only seven objective fields and bounds approval by the next change of time band", async () => {
    const { detail, command } = scenario();
    const { preview, actions } = await detail();
    expect(actions).toEqual(["authorize"]);
    expect(preview!.input).toEqual({ status: "waiting", inputCount: 1, pendingHelpCount: 1, blockerCount: 0,
      followUpCount: 0, nextCheckin: "within_day", finalDeadline: "within_week" });
    expect(preview).toMatchObject({ estimatedUnits: "50", maxUnits: "100", expiresAt: later(150).toISOString() });
    expect(JSON.stringify(preview)).not.toContain("private");
    await expect(command(actor, { action: "authorize", issueId, expectedVersion: 4,
      digest: preview!.digest, expiresAt: later(151).toISOString() }, 22)).rejects.toThrow();
    expect(() => previewDeadline(start, [], later(901).toISOString())).toThrow();
  });

  it("requires the current owner's own decision and the same executor session", async () => {
    const { authorize, command, detail, state } = scenario();
    const digest = await authorize();
    const approve = { action: "approve" as const, ...target, effectVersion: 1, digest };
    expect((await detail(payer)).actions).toContain("approve");
    await expect(command(actor, approve, 21)).rejects.toThrow();
    state.session = false;
    await expect(command(payer, approve, 21)).rejects.toThrow();
    state.session = true;
    await command(payer, approve, 21);
    await expect(command({ ...actor, sessionId: "new" },
      { ...approve, action: "execute", effectVersion: 2 }, 22)).rejects.toThrow();
    expect(hooks.dispatch).not.toHaveBeenCalled();
  });

  it("rejects a changed route, exact-expiry, version and same-version follow-up drift", async () => {
    const { approve, command, state } = scenario();
    const execute = await approve();
    hooks.route.mockResolvedValueOnce({ ...route, revision: "rotated" });
    await expect(command(actor, execute, 23)).rejects.toThrow();
    state.card.followUps.push("private");
    await expect(command(actor, execute, 23)).rejects.toThrow();
    state.card.followUps.pop();
    state.card.version++;
    await expect(command(actor, execute, 23)).rejects.toThrow();
    state.card.version--;
    state.now = later(150);
    await expect(command(actor, execute, 23)).rejects.toThrow();
    expect(hooks.dispatch).not.toHaveBeenCalled();
    expect(replaceable(state.effect!, state.now)).toBe(true);
    expect(semanticKey(companyId, issueId, 4)).not.toEqual(semanticKey(companyId, issueId, 5));
  });

  it("claims once before dispatch, holds in admission and rejects a second admission or stale candidate", async () => {
    const { approve, command, state, db } = scenario();
    const execute = await approve();
    const prepared = await command(actor, execute, 22);
    expect(hooks.dispatch).not.toHaveBeenCalled();
    await expect(command(actor, { ...execute, effectVersion: 3 }, 23)).rejects.toThrow();
    await prepared.afterCommit!();
    expect(hooks.hold).toHaveBeenCalledExactlyOnceWith(db, companyId, effectId, invocationId);
    expect(state.effect).toMatchObject({ status: "running", settlement: "held", approvalReceiptId: id(21),
      consumeReceiptId: id(22), invocationId });
    const options: ExecutionDecisionOptions = hooks.dispatch.mock.calls[0][1];
    expect(options.input).toEqual(state.effect!.preview.input);
    await expect(options.admit(db, { invocationId: id(99), route })).rejects.toThrow();
    expect(hooks.hold).toHaveBeenCalledTimes(1);
    expect(await options.validate(db, { invocationId, candidate })).toEqual(candidate);
    expect(await options.validate(db, { invocationId: id(99), candidate })).toBeNull();
    const extra = { ...candidate, text: "untrusted" };
    expect(await options.validate(db, { invocationId, candidate: extra })).toBeNull();
    hooks.checkInputs.mockRejectedValueOnce(notFound());
    expect(await options.validate(db, { invocationId, candidate })).toBeNull();
    state.session = false;
    expect(await options.validate(db, { invocationId, candidate })).toBeNull();
    state.session = true;
    hooks.checkInputs.mockRejectedValueOnce(new Error("storage failure"));
    await expect(options.validate(db, { invocationId, candidate })).rejects.toThrow("storage failure");
    const lockFailure = Object.assign(new HttpError(409, "lock conflict"), { cause: { code: "55P03" } });
    hooks.checkInputs.mockRejectedValueOnce(lockFailure);
    await expect(options.validate(db, { invocationId, candidate })).rejects.toBe(lockFailure);
    state.effect!.status = "unknown";
    state.effect!.version++;
    expect(await options.validate(db, { invocationId, candidate })).toEqual(candidate);
    state.now = later(100);
    expect(await options.validate(db, { invocationId, candidate })).toBeNull();
    expect(replaceable(state.effect!, later(1000))).toBe(false);
  });

  it("cancels a committed claim before admission, without reserving credits", async () => {
    const { approve, command, state } = scenario();
    const pending = await command(actor, await approve(), 22);
    await command(payer, { action: "cancel", ...target, effectVersion: 3 }, 23);
    await expect(pending.afterCommit!()).rejects.toThrow();
    expect(state.effect!.status).toBe("cancelled");
    expect(hooks.hold).not.toHaveBeenCalled();
  });

  it.each(["takeover", "demotion", "tariff", "changed signer", "missing budget"])(
    "must recheck %s under the native lock before holding credits", async (change) => {
      const { approve, command, state } = scenario();
      const pending = await command(actor, await approve(), 22);
      if (change === "takeover") state.card.status = "paused";
      if (change === "demotion") state.members.owner.role = "admin";
      if (change === "tariff") state.rate.version++;
      if (change === "changed signer") state.members.owner.generation = id(90);
      if (change === "missing budget") hooks.limits.mockResolvedValueOnce({ blockers: ["budget"] });
      await expect(pending.afterCommit!()).rejects.toThrow();
      expect(hooks.hold).not.toHaveBeenCalled();
      expect(state.effect!.invocationId).toBeNull();
    },
  );

  it("retains a claim on transport failure and only withdraws it on explicit non-admission", async () => {
    const first = scenario();
    const pending = await first.command(actor, await first.approve(), 22);
    hooks.dispatch.mockRejectedValueOnce(new Error("lost response"));
    await expect(pending.afterCommit!()).rejects.toThrow("lost response");
    expect(await first.detail()).toMatchObject({ actions: ["cancel"], blockers: ["pending"] });
    const second = scenario();
    const refused = await second.command(actor, await second.approve(), 22);
    hooks.dispatch.mockResolvedValueOnce({ status: "unavailable", reason: "connection_unavailable" });
    await refused.afterCommit!();
    expect(second.state.effect!.status).toBe("cancelled");
    expect(hooks.hold).not.toHaveBeenCalled();
  });

  it.each([409, 412])("withdraws only the original claim when native admission confirms rollback of %i", async (status) => {
    const { approve, command, state, db } = scenario();
    const execute = await approve();
    const pending = await command(actor, execute, 22);
    if (status === 409) hooks.limits.mockResolvedValueOnce({ blockers: ["budget"] });
    else state.members.owner.role = "admin";
    hooks.dispatch.mockImplementationOnce(async (_context, options: ExecutionDecisionOptions) => {
      await expect(options.admit(db, { invocationId, route })).rejects.toMatchObject({ status });
      return { status: "unavailable", reason: "access_denied" };
    });
    await pending.afterCommit!();
    expect(state.effect).toMatchObject({
      status: "cancelled", version: 4, settlement: "none", invocationId: null, consumeReceiptId: id(22),
    });
    await expect(command(actor, { ...execute, effectVersion: 4 }, 23)).rejects.toThrow();
    expect(hooks.dispatch).toHaveBeenCalledTimes(1);
    expect(hooks.hold).not.toHaveBeenCalled();
  });

  it.each(["cancel", "replacement", "handover", "revocation", "expiry"])(
    "leaves a stale claim untouched on confirmed refusal after %s", async (change) => {
      const { approve, command, state } = scenario();
      const pending = await command(actor, await approve(), 22);
      if (change === "cancel") await command(payer, { action: "cancel", ...target, effectVersion: 3 }, 23);
      if (change === "replacement") Object.assign(state.effect!, { id: id(98), consumeReceiptId: id(99) });
      if (change === "handover") state.card.version++;
      if (change === "revocation") state.members.worker.role = "viewer";
      if (change === "expiry") state.now = later(150);
      const before = structuredClone(state.effect);
      hooks.dispatch.mockResolvedValueOnce({ status: "unavailable", reason: "connection_unavailable" });
      await pending.afterCommit!();
      expect(state.effect).toEqual(before);
      expect(hooks.dispatch).toHaveBeenCalledTimes(1);
      expect(hooks.hold).not.toHaveBeenCalled();
    },
  );

  it.each(["admission", "settlement", "withdrawal", "withdrawal lock"])(
    "propagates an unconfirmed %s error even with the same HTTP status as a known refusal", async (phase) => {
      const { approve, command, state, db } = scenario();
      const execute = await approve();
      const pending = await command(actor, execute, 22);
      const failure = phase === "withdrawal lock"
        ? Object.assign(new HttpError(412, "unconfirmed"), { cause: { code: "40001" } })
        : new HttpError(phase === "settlement" ? 412 : 409, "unconfirmed");
      hooks.dispatch.mockImplementationOnce(async (_context, options: ExecutionDecisionOptions) => {
        if (phase === "settlement") await options.admit(db, { invocationId, route });
        if (phase === "withdrawal" || phase === "withdrawal lock") {
          hooks.current.mockRejectedValueOnce(failure);
          return { status: "unavailable", reason: "connection_unavailable" };
        }
        throw failure;
      });
      await expect(pending.afterCommit!()).rejects.toBe(failure);
      expect(state.effect).toMatchObject(phase === "settlement" ?
        { status: "running", settlement: "held", invocationId } :
        { status: "approved", consumeReceiptId: id(22), invocationId: null });
      await expect(command(actor, { ...execute, effectVersion: state.effect!.version }, 23)).rejects.toThrow();
      expect(hooks.dispatch).toHaveBeenCalledTimes(1);
      expect(hooks.hold).toHaveBeenCalledTimes(phase === "settlement" ? 1 : 0);
    },
  );

  it.each(["running", "unknown"] as const)("preserves a %s invocation despite a conflicting refusal", async (status) => {
    const { approve, command, state, db } = scenario();
    const execute = await approve();
    const pending = await command(actor, execute, 22);
    hooks.dispatch.mockImplementationOnce(async (_context, options: ExecutionDecisionOptions) => {
      await options.admit(db, { invocationId, route });
      if (status === "unknown") Object.assign(state.effect!, { status, version: 5 });
      return { status: "unavailable", reason: "access_denied" };
    });
    await expect(pending.afterCommit!()).rejects.toMatchObject({ status: 412 });
    expect(state.effect).toMatchObject({ status, settlement: "held", invocationId, consumeReceiptId: id(22) });
    await expect(command(actor, { ...execute, effectVersion: state.effect!.version }, 23)).rejects.toThrow();
    expect(hooks.hold).toHaveBeenCalledTimes(1);
    expect(hooks.dispatch).toHaveBeenCalledTimes(1);
  });

  it("uses the durable settlement for both disclosure and review, including after a reversal", async () => {
    const { approve, command, state, detail } = scenario();
    await (await command(actor, await approve(), 22)).afterCommit!();
    const review = { action: "review", ...target, effectVersion: 5, decision: "verify" } as const;
    // Even a stale payload must not override a rejection or an unresolved hold.
    for (const result of [
      { status: "failed", settlement: "released", candidate },
      { status: "unknown", settlement: "held", candidate },
      { status: "succeeded", settlement: "released", candidate },
      { status: "succeeded", settlement: "settled", candidate: { ...candidate, text: "untrusted" } },
    ]) {
      Object.assign(state.effect!, result, { version: 5 });
      expect(await detail()).toMatchObject({ actions: [], effect: { candidate: null } });
      await expect(command(actor, review, 24)).rejects.toThrow();
    }
    Object.assign(state.effect!, { status: "succeeded", settlement: "reversed", candidate, chargedUnits: 0n });
    expect(await detail()).toMatchObject({ actions: ["review"], effect: { candidate, chargedUnits: "0" } });
    expect(hooks.dispatch).toHaveBeenCalledTimes(1);
  });

  it("reviews a validated result once without new authorization or signing the delivery", async () => {
    const { approve, command, state, detail } = scenario();
    await (await command(actor, await approve(), 22)).afterCommit!();
    Object.assign(state.effect!, { status: "succeeded", version: 5, candidate, settlement: "settled", chargedUnits: 40n });
    hooks.enabled.mockReturnValue(false);
    const before = structuredClone(state.card);
    expect(await detail()).toMatchObject({ actions: ["review"], effect: { candidate, chargedUnits: "40" } });
    await command(actor, { action: "review", ...target, effectVersion: 5, decision: "return" }, 24);
    expect(state.card).toEqual(before);
    expect(state.effect!.decision).toBe("return");
    expect(executionActions({ isOwner: true, isReviewer: true, isExecutor: false },
      state.effect, start, [], true)).toEqual([]);
    expect(hooks.dispatch).toHaveBeenCalledTimes(1);
  });
});
