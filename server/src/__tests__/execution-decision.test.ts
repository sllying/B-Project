import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import {
  budgetReservations, companies, companyDecisionModels, companySecrets, costEvents,
  decisionInvocations, executionEffects, type Db,
} from "@paperclipai/db";
import { DECISION_MODELS, DECISION_TEST_REQUEST, type ExecutionInput } from "@paperclipai/shared";
import { HttpError } from "../errors.js";
import { decisionModelService, defineDecisionFeature, settingsDecisionTest } from "../services/decision-models.js";
import { decisionReceipt, runDecisionProvider, type DecisionProviderOutcome } from "../services/decision-model-provider.js";
import {
  cardDecisionOutcome, cardDecisionRequest, EXECUTION_DECISION_FEATURE_ID, executionEnabled,
  type ExecutionDecisionOptions,
} from "../services/execution/decision.js";

const deps = vi.hoisted(() => ({
  credential: vi.fn(), select: vi.fn(), budget: vi.fn(), cost: vi.fn(), correction: vi.fn(),
  finish: vi.fn(), transport: vi.fn(), sdk: vi.fn(),
}));
vi.mock("../services/ai-connections.js", () => ({
  aiConnectionService: () => ({ selectDecision: deps.select, credential: deps.credential }),
}));
vi.mock("../services/quote-access.js", () => ({
  activeMember: vi.fn(), databaseTime: async () => new Date(), lockIssue: async () => ({ id: "private-task", projectId: null }),
}));
vi.mock("../services/access.js", () => ({ accessService: () => ({ decide: async () => ({ allowed: true }) }) }));
vi.mock("../services/budgets.js", () => ({
  budgetPoliciesForRun: () => undefined, budgetServiceInTransaction: () => ({ evaluateAdmission: deps.budget }),
}));
vi.mock("../services/costs.js", () => ({ createCostEventInTransaction: deps.cost }));
vi.mock("../services/accounting-corrections.js", () => ({ applyCostCorrectionInTransaction: deps.correction }));
vi.mock("../services/execution/wallet.js", () => ({ finishExecutionCredits: deps.finish }));
vi.mock("../services/activity-log.js", () => ({ logActivity: vi.fn(), publishActivity: vi.fn() }));
vi.mock("../services/budget-evaluation-work.js", () => ({ queueBudgetEvaluation: vi.fn() }));
vi.mock("../services/budget-tracing.js", () => ({ withBudgetSpan: (_name: string, work: () => unknown) => work() }));
vi.mock("../services/delivery-work-notifications.js", () => ({ DELIVERY_QUEUES: {}, notifyDeliveryWork: vi.fn() }));
vi.mock("../middleware/logger.js", () => ({ logger: { warn: vi.fn() } }));
vi.mock("@ai-sdk/openai", () => ({ createOpenAI: deps.sdk }));
vi.mock("@openrouter/ai-sdk-provider", () => ({ createOpenRouter: vi.fn() }));
vi.mock("ai", () => ({ experimental_decide: ({ model }: { model: { doDecide(): unknown } }) => model.doDecide() }));

const context = { companyId: "company", issueId: "private-task", userId: "private-member" };
const input: ExecutionInput = {
  status: "waiting", inputCount: 2, blockerCount: 1, pendingHelpCount: 0,
  followUpCount: 1, nextCheckin: "within_day", finalDeadline: "within_week",
};
const model = DECISION_MODELS.openai.id;
const candidate = { risk: "medium", nextStep: "resolve_blockers" } as const;
const answers = {
  risk: { type: "choice", choice: candidate.risk },
  nextStep: { type: "choice", choice: candidate.nextStep },
} as const;
const usage = { inputTokens: 127, outputTokens: 0 };
const success: DecisionProviderOutcome = { answers, receipt: decisionReceipt("openai", { usage }) };

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
  vi.stubEnv("PAPERCLIP_ADAPTERS", "[]");
  vi.stubEnv("BPROJECT_CARD_RISK_ENABLED", "1");
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

// Keep native admission, transaction callbacks, late-receipt selection and
// settlement intact. Only the storage driver and external effects are doubles.
function fixture() {
  const updatedAt = new Date();
  const expiresAt = new Date(Date.now() + 60_000);
  const config = { enabled: true, companyId: context.companyId, connectionId: "connection", grantId: "grant",
    model, provider: "openai", updatedAt };
  const secret = { id: "ref", scope: "company", status: "active", version: 1 };
  deps.select.mockResolvedValue({
    connection: { id: config.connectionId, updatedAt },
    grant: { id: config.grantId, updatedAt, credentialSecretRefs: [{ configPath: "ai.credential", secretId: secret.id }] },
    provider: config.provider,
  });
  deps.credential.mockResolvedValue("unused");
  deps.budget.mockResolvedValue({ block: null, policies: [], observations: [] });
  const rows = new Map<unknown, Record<string, unknown>>([
    [companyDecisionModels, config], [companySecrets, secret], [companies, { status: "active" }],
  ]);
  const phases: string[] = [];
  const filters: SQL[] = [];
  const beforeCommit = vi.fn();
  const execute = vi.fn();
  const stale: Record<string, unknown>[] = [];
  const order: SQL[] = [];
  const driver = {
    execute,
    async transaction(work: (tx: unknown) => Promise<unknown>) {
      phases.push("begin");
      const snapshot = new Map(rows);
      try {
        const result = await work(driver);
        beforeCommit();
        phases.push("commit");
        return result;
      } catch (error) {
        rows.clear();
        for (const [table, row] of snapshot) rows.set(table, row);
        phases.push("rollback");
        throw error;
      }
    },
    select: (fields?: Record<string, unknown>) => ({
      from(table: unknown) {
        const row = rows.get(table);
        if (table === decisionInvocations && fields?.status) phases.push("final");
        const query = Object.assign(Promise.resolve(row ? [{ ...row }] : []), {
          where: (filter: SQL) => { filters.push(filter); return query; },
          for: () => query, orderBy: (...args: SQL[]) => { if (table === decisionInvocations) order.push(...args); return query; },
          limit: () => table === decisionInvocations && stale.length ? stale : query,
          leftJoin: () => query, innerJoin: () => query,
        });
        return query;
      },
    }),
    insert: (table: unknown) => ({
      values(values: Record<string, unknown>) {
        const row = table === budgetReservations ? { ...values, state: "held" }
          : { ...values, status: "running", startedAt: new Date() };
        rows.set(table, row);
        return { returning: () => [{ ...row }] };
      },
    }),
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => ({ where: () => rows.set(table, {
        ...rows.get(table), ...values, ...("durationMs" in values ? { durationMs: 1 } : {}),
      }) }),
    }),
  };
  const db = driver as unknown as Db;
  const provider = vi.fn<typeof runDecisionProvider>().mockImplementation(async () => {
    phases.push("provider");
    return success;
  });
  deps.cost.mockImplementation((_tx, _id, event) => {
    rows.set(costEvents, { id: "native-cost", ...event });
    return { id: "native-cost" };
  });
  deps.finish.mockImplementation(() => { phases.push("finish"); return true; });
  const service = decisionModelService(db, { provider });
  async function options(): Promise<ExecutionDecisionOptions> {
    const route = await service.executionRoute(context);
    if (!route) throw new Error("Missing test route");
    return {
      input, expiresAt, route, maxCostCents: "0.0130001",
      async admit(tx, { invocationId }) {
        expect(tx).toBe(db);
        expect(rows.get(budgetReservations)).toMatchObject({ decisionInvocationId: invocationId, amountCents: "0.0130001" });
        phases.push("admit");
        rows.set(executionEffects, { preview: { input, provider: "openai", model }, expiresAt, reconcileBy: expiresAt,
          maxCostCents: "0.0130001", remainingMs: 60_000 });
      },
      async validate(tx, result) {
        expect(tx).toBe(db);
        phases.push("validate");
        return result.candidate;
      },
    };
  }
  return { db, service, provider, options, rows, phases, filters, secret, beforeCommit, execute, stale, order };
}

describe("bounded card decisions", () => {
  it("keeps the existing generic service available only outside the restricted deployment", async () => {
    const { db, service } = fixture();
    const generic = { companyId: context.companyId, actor: { type: "board" as const, userId: context.userId }, feature: settingsDecisionTest };
    expect(() => defineDecisionFeature(EXECUTION_DECISION_FEATURE_ID)).toThrow();
    for (const enabled of [undefined, "1"]) {
      vi.stubEnv("BPROJECT_CARD_RISK_ENABLED", enabled);
      expect(await service.availability(generic)).toMatchObject({ available: false, reason: "disabled" });
      expect(await service.decide(generic, DECISION_TEST_REQUEST)).toMatchObject({ status: "unavailable" });
      expect((await runDecisionProvider({ provider: "openai", model, apiKey: "", request: cardDecisionRequest(input),
        signal: AbortSignal.timeout(1000) }, { fetch: deps.transport })).noProviderWork).toBe(true);
    }
    expect(deps.sdk).not.toHaveBeenCalled();
    expect(deps.credential).not.toHaveBeenCalled();
    vi.stubEnv("PAPERCLIP_ADAPTERS", undefined);
    expect(executionEnabled()).toBe(false);
    expect(await decisionModelService(db).executionRoute(context)).toBeNull();
    vi.stubEnv("BPROJECT_MANUAL_ONLY", undefined);
    vi.stubEnv("BPROJECT_CARD_RISK_ENABLED", undefined);
    expect(await service.availability(generic)).toEqual({ available: true });
  });

  it("rejects extra input, a stale secret generation, missing hooks and an unbound admission", async () => {
    const f = fixture();
    const opts = await f.options();
    expect(() => cardDecisionRequest({ ...input, text: "private" } as ExecutionInput)).toThrow();
    await expect(f.service.executeCard(context, { ...opts, validate: undefined! })).rejects.toThrow();
    f.secret.version++;
    expect(await f.service.executeCard(context, opts)).toMatchObject({ status: "unavailable" });
    expect(deps.credential).not.toHaveBeenCalled();
    await expect(f.service.executeCard(context, { ...await f.options(), admit: async () => {} })).rejects.toThrow();
    expect(f.provider).not.toHaveBeenCalled();
  });

  it("checks rotation under lock after credential resolution, before spending any budget", async () => {
    const f = fixture();
    const opts = await f.options();
    deps.credential.mockImplementationOnce(async () => { f.secret.version++; return "unused"; });
    expect(await f.service.executeCard(context, opts)).toMatchObject({ status: "unavailable", reason: "connection_unavailable" });
    expect(f.provider).not.toHaveBeenCalled();
    expect(f.rows.has(budgetReservations)).toBe(false);
  });

  it.each([409, 412])("only reports a confirmed pre-commit business rejection as unavailable (%i)", async status => {
    const f = fixture();
    const opts = await f.options();
    const error = new HttpError(status, "refused");
    const reject = () => { throw error; };
    expect(await f.service.executeCard(context, { ...opts, admit: reject })).toMatchObject({ status: "unavailable" });
    expect(f.phases).toEqual(["begin", "rollback"]);
    expect(f.rows.has(decisionInvocations)).toBe(false);
    const lockFailure = Object.assign(new HttpError(status, "lock"), { cause: { code: "55P03" } });
    await expect(f.service.executeCard(context, { ...opts, admit: async () => { throw lockFailure; } }))
      .rejects.toMatchObject({ code: "55P03" });
    f.beforeCommit.mockImplementationOnce(reject);
    await expect(f.service.executeCard(context, opts)).rejects.toBe(error);
    expect(f.provider).not.toHaveBeenCalled();
    deps.finish.mockImplementationOnce(reject);
    await expect(f.service.executeCard(context, opts)).rejects.toBe(error);
    expect(f.provider).toHaveBeenCalledOnce();
    expect(f.rows.get(decisionInvocations)?.status).toBe("running");
  });

  it("uses the database lease even when the host clock is ahead and refuses a nonpositive lease", async () => {
    const f = fixture();
    const opts = await f.options();
    vi.spyOn(Date, "now").mockReturnValue(opts.expiresAt.getTime() + 60_000);
    expect(await f.service.executeCard(context, { ...opts, expiresAt: new Date(0) })).toMatchObject({ status: "unavailable" });
    expect(deps.credential).not.toHaveBeenCalled();
    expect(await f.service.executeCard(context, { ...opts, async admit(tx, binding) {
      await opts.admit(tx, binding);
      f.rows.get(executionEffects)!.remainingMs = 0;
    } })).toMatchObject({ status: "unavailable" });
    expect(f.provider).not.toHaveBeenCalled();
    await f.service.executeCard(context, opts);
    expect(f.provider).toHaveBeenCalledOnce();
  });

  it.each(["query", "transport"])("subtracts monotonic elapsed time through %s even with a slow host clock", async phase => {
    const f = fixture();
    const opts = await f.options();
    vi.spyOn(Date, "now").mockReturnValue(0);
    let elapsed = 0;
    vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    if (phase === "query") f.beforeCommit.mockImplementationOnce(() => { elapsed = 60_000; });
    deps.sdk.mockImplementation(({ fetch: send }) => ({
      decisionModel: () => ({ async doDecide() {
        elapsed = 60_000;
        await send("https://api.openai.com/v1/decisions", { method: "POST" });
        return { answers, usage };
      } }),
    }));
    f.provider.mockImplementation(args => runDecisionProvider(args, { fetch: deps.transport }));
    await f.service.executeCard(context, opts);
    expect(f.provider).toHaveBeenCalledTimes(phase === "query" ? 0 : 1);
    expect(deps.transport).not.toHaveBeenCalled();
    expect(f.rows.get(decisionInvocations)).toMatchObject({ status: "failed", errorCode: "not_dispatched" });
    expect(f.rows.get(budgetReservations)?.state).toBe("released");
  });

  it.each([[0, 30_000], [58_000, 2_000]])("limits an in-flight call after %i ms spent admitting it", async (elapsed, limit) => {
    const f = fixture();
    const timeout = new AbortController();
    const createTimeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    f.beforeCommit.mockImplementationOnce(() => { clock.mockReturnValue(elapsed); });
    deps.transport.mockImplementationOnce(async () => {
      timeout.abort();
      throw new Error("transport aborted");
    });
    deps.sdk.mockImplementation(({ fetch: send }) => ({
      decisionModel: () => ({ doDecide: () => send("https://api.openai.com/v1/decisions", { method: "POST" }) }),
    }));
    f.provider.mockImplementation(args => runDecisionProvider(args, { fetch: deps.transport }));
    await f.service.executeCard(context, await f.options());
    expect(createTimeout).toHaveBeenCalledWith(limit);
    expect(deps.transport).toHaveBeenCalledOnce();
    expect(deps.transport.mock.calls[0][1].signal.aborted).toBe(true);
    expect(f.rows.get(decisionInvocations)).toMatchObject({ status: "unknown", errorCode: "provider_unknown" });
    expect(deps.finish.mock.calls[0][3]).toBeNull();
  });

  it("checks the same exact native exposure at preview and admission before committing a hold", async () => {
    const f = fixture();
    deps.budget.mockResolvedValue({ block: null, policies: [{ amount: 1, reservationCents: "0.01" }],
      observations: [{ ledgerCents: "0.9800000", effectiveHeldCents: "0.0070000" }] });
    expect(await f.service.executionBudgetAvailable(context.companyId, null, "0.0130000")).toBe(true);
    expect(await f.service.executionBudgetAvailable(context.companyId, null, "0.0130001")).toBe(false);
    expect(await f.service.executeCard(context, await f.options())).toEqual({ status: "unavailable", reason: "budget_blocked" });
    expect(f.provider).not.toHaveBeenCalled();
    expect(f.rows.has(decisionInvocations)).toBe(false);
  });

  it("commits admission before the single transport, then validates and finishes inside settlement", async () => {
    const f = fixture();
    const result = await f.service.executeCard(context, await f.options());
    const invocation = f.rows.get(decisionInvocations)!;
    expect(result).toEqual({ status: "completed", invocationId: invocation.id });
    expect(f.phases).toEqual(["begin", "admit", "commit", "provider", "begin", "validate", "finish", "final", "commit"]);
    expect(f.provider.mock.calls[0][0].request).toEqual(cardDecisionRequest(input));
    expect(deps.finish).toHaveBeenCalledWith(f.db, context.companyId, invocation.id, candidate);
    expect(invocation).toMatchObject({ status: "succeeded", actorType: "system", issueId: null, responsibleUserId: null });
    expect(JSON.stringify([invocation, deps.credential.mock.calls[0][2], f.rows.get(costEvents)]))
      .not.toMatch(/private-task|private-member|blockerCount|resolve_blockers/);
    f.rows.delete(decisionInvocations);
    await f.service.history(context.companyId, { type: "board", userId: context.userId });
    const filter = new PgDialect().sqlToQuery(f.filters.at(-1)!);
    expect(filter.params).toContain(EXECUTION_DECISION_FEATURE_ID);
    expect(filter.sql).toContain("<>");
  });

  it("keeps upstream cost when the actor loses permission and never substitutes another answer", async () => {
    const f = fixture();
    await f.service.executeCard(context, { ...await f.options(), validate: async () => ({ ...candidate, risk: "low" }) });
    expect(f.rows.get(decisionInvocations)).toMatchObject({ status: "failed", errorCode: "authorization_changed" });
    expect(f.rows.get(costEvents)).toMatchObject({ costCents: success.receipt.costCents });
    expect(deps.finish).toHaveBeenCalledWith(f.db, context.companyId, expect.any(String), null);
  });

  it.each([
    ["failed", "authorization_changed", false], ["failed", "usage_exceeded", true], ["unknown", "incomplete_receipt", true],
  ] as const)("reads the final %s after wallet revalidation (%s) and preserves the native charge", async (status, errorCode, changed) => {
    const f = fixture();
    deps.finish.mockImplementationOnce(() => {
      expect(f.phases.at(-1)).toBe("validate");
      const row = f.rows.get(decisionInvocations)!;
      f.rows.set(decisionInvocations, { ...row, status, errorCode });
      return changed;
    });
    const result = await f.service.executeCard(context, await f.options());
    const row = f.rows.get(decisionInvocations)!;
    expect(f.phases.slice(-2)).toEqual(["final", "commit"]);
    expect(result).toEqual({ status: "completed", invocationId: row.id });
    expect(row).toMatchObject({ status, errorCode, costEventId: "native-cost" });
    expect(f.rows.get(costEvents)?.costCents).toBe(success.receipt.costCents);
    expect(f.rows.get(budgetReservations)?.state).toBe("settled");
    expect(deps.cost).toHaveBeenCalledOnce();
    expect(deps.finish).toHaveBeenCalledOnce();
    expect(f.provider).toHaveBeenCalledOnce();
  });

  it.each([true, false])("pins one native endpoint, refuses redirects and consumes its permit once (approved endpoint %s)", async approved => {
    const f = fixture();
    const url = approved ? "https://api.openai.com/v1/decisions" : "https://example.invalid/v1/decisions";
    deps.transport.mockResolvedValue({ ok: true });
    deps.sdk.mockImplementation(({ fetch: send }) => ({
      decisionModel: () => ({
        async doDecide() {
          await send(url, { method: "POST" });
          return { answers, usage, response: { id: "invalid private response text" } };
        },
      }),
    }));
    f.provider.mockImplementation(args => runDecisionProvider(args, { fetch: deps.transport }));
    await f.service.executeCard(context, await f.options());
    const sameAttempt = f.provider.mock.calls[0][0];
    expect(await runDecisionProvider(sameAttempt, { fetch: deps.transport })).toMatchObject({ noProviderWork: true });
    expect(deps.transport).toHaveBeenCalledTimes(approved ? 1 : 0);
    if (approved) expect(deps.transport).toHaveBeenCalledWith(url, { method: "POST", signal: sameAttempt.signal, redirect: "error" });
    expect(f.rows.get(costEvents)?.providerRequestId).toBeNull();
    expect(f.rows.get(decisionInvocations)?.status).toBe(approved ? "succeeded" : "failed");
    expect(f.rows.get(budgetReservations)?.state).toBe(approved ? "settled" : "released");
  });

  it("stops a cancelled dispatch after commit and before the provider", async () => {
    const f = fixture();
    const opts = await f.options();
    const controller = new AbortController();
    await f.service.executeCard(context, { ...opts, async admit(tx, binding) {
      await opts.admit(tx, binding);
      controller.abort();
    } }, controller.signal);
    expect(f.provider).not.toHaveBeenCalled();
    expect(f.rows.get(decisionInvocations)).toMatchObject({ status: "failed", errorCode: "not_dispatched" });
    expect(f.rows.get(budgetReservations)?.state).toBe("released");
    expect(deps.finish.mock.calls[0][3]).toBeNull();
  });

  it("keeps a broken response stream unknown, without retrying the transport or inventing usage", async () => {
    const f = fixture();
    deps.transport.mockResolvedValue({ ok: true });
    deps.sdk.mockImplementation(({ fetch: send }) => ({
      decisionModel: () => ({
        async doDecide() {
          await send("https://api.openai.com/v1/decisions", { method: "POST" });
          throw new TypeError("private response stream failed");
        },
      }),
    }));
    f.provider.mockImplementation(args => runDecisionProvider(args, { fetch: deps.transport }));
    await f.service.executeCard(context, await f.options());
    expect(deps.transport).toHaveBeenCalledOnce();
    expect(f.rows.get(decisionInvocations)).toMatchObject({ status: "unknown", errorCode: "provider_unknown" });
    expect(f.rows.get(costEvents)?.costStatus).toBe("unpriced");
    expect(deps.finish.mock.calls[0][3]).toBeNull();
    expect(JSON.stringify([...f.rows.values()])).not.toContain("private response stream failed");
  });

  it("releases a rejected result while retaining charged provider usage", async () => {
    const f = fixture();
    deps.transport.mockRejectedValueOnce({ statusCode: 422, data: { usage: { input_tokens: 127, output_tokens: 0 } } });
    deps.sdk.mockImplementation(({ fetch: send }) => ({
      decisionModel: () => ({ doDecide: () => send("https://api.openai.com/v1/decisions", { method: "POST" }) }),
    }));
    f.provider.mockImplementation(args => runDecisionProvider(args, { fetch: deps.transport }));
    await f.service.executeCard(context, await f.options());
    expect(deps.transport).toHaveBeenCalledOnce();
    expect(f.rows.get(decisionInvocations)?.status).toBe("failed");
    expect(f.rows.get(costEvents)?.costCents).toBe(success.receipt.costCents);
    expect(f.rows.get(budgetReservations)?.state).toBe("settled");
    expect(deps.finish.mock.calls[0][3]).toBeNull();
  });

  it("recovers on a fresh instance with the feature off and corrects one event on a verified late receipt", async () => {
    const f = fixture();
    f.provider.mockImplementationOnce(async () => {
      vi.stubEnv("BPROJECT_CARD_RISK_ENABLED", undefined);
      await decisionModelService(f.db).recoverInterrupted();
      expect(f.rows.get(decisionInvocations)).toMatchObject({ status: "unknown", errorCode: "interrupted" });
      vi.stubEnv("BPROJECT_CARD_RISK_ENABLED", "1");
      return { ...success, receipt: { ...success.receipt, providerRequestId: "req-private" } };
    });
    await f.service.executeCard(context, await f.options());
    await decisionModelService(f.db).recoverInterrupted();
    expect(f.provider).toHaveBeenCalledOnce();
    expect(deps.cost).toHaveBeenCalledOnce();
    expect(deps.correction).toHaveBeenCalledOnce();
    expect(deps.correction.mock.calls[0][2]).toMatchObject({ eventId: "native-cost", correctedCents: success.receipt.costCents });
    expect(JSON.stringify(deps.correction.mock.calls[0][2].pricing)).not.toContain("req-private");
    expect(f.rows.get(decisionInvocations)?.providerRequestId).toBe("req-private");
    expect(deps.finish.mock.calls.map(call => call[3])).toEqual([null, candidate]);
    expect(f.rows.get(decisionInvocations)).toMatchObject({ status: "succeeded", costEventId: "native-cost" });
  });

  it("separates invalid results, no work and missing or uncertain receipts", () => {
    expect(cardDecisionOutcome(success).candidate).toEqual(candidate);
    expect(cardDecisionOutcome({ ...success, answers: { ...answers, extra: answers.risk } }).status).toBe("failed");
    expect(cardDecisionOutcome({ ...success, noProviderWork: true }).status).toBe("failed");
    expect(cardDecisionOutcome({ ...success, errorCode: "timeout" }).status).toBe("unknown");
    expect(cardDecisionOutcome({ ...success, receipt: { ...success.receipt, outputTokens: null } }).status).toBe("unknown");
    expect(cardDecisionOutcome({ ...success, receipt: decisionReceipt("openrouter", { usage }) }).status).toBe("unknown");
  });

  it("leaves ambiguous zero prices unpriced and preserves the ordinary reported-zero contract", async () => {
    const router = (cost: number) => decisionReceipt("openrouter", { usage, providerMetadata: { openrouter: { usage: { cost } } } });
    const zero = decisionReceipt("openai", { usage: { inputTokens: 0, outputTokens: 0 } });
    for (const receipt of [zero, router(0), router(1e-10), router(Number.MIN_VALUE)]) {
      expect(receipt).toMatchObject({ costStatus: "unpriced", costCents: null });
      expect(cardDecisionOutcome({ answers, receipt }).status).toBe("unknown");
    }
    expect(router(5e-10)).toMatchObject({ costStatus: "reported", costCents: "0.0000001" });
    const f = fixture();
    f.provider.mockResolvedValue({ answers, receipt: { ...zero, costCents: "0.0000000", costStatus: "reported" } });
    await f.service.executeCard(context, await f.options());
    expect(f.rows.get(decisionInvocations)).toMatchObject({ status: "unknown", errorCode: "incomplete_receipt" });
    expect(f.rows.get(costEvents)?.costStatus).toBe("unpriced");
    expect(f.rows.get(budgetReservations)?.state).toBe("held");
    expect(deps.finish.mock.calls[0][3]).toBeNull();
    vi.stubEnv("BPROJECT_MANUAL_ONLY", undefined);
    vi.stubEnv("BPROJECT_CARD_RISK_ENABLED", undefined);
    expect(router(0)).toMatchObject({ costStatus: "reported", costCents: "0.0000000" });
  });

  it("orders recovery by database age, bounds lock waits and isolates a broken row before signalling retry", async () => {
    const f = fixture();
    const invocation = { companyId: context.companyId, id: "second", feature: EXECUTION_DECISION_FEATURE_ID,
      provider: "openai", status: "running", startedAt: new Date(), projectId: null };
    f.rows.set(decisionInvocations, invocation);
    f.stale.push({ ...invocation, id: "first" }, invocation);
    f.execute.mockRejectedValueOnce(new Error("private lock failure"));
    vi.spyOn(Date, "now").mockReturnValue(200_000);
    await expect(f.service.recoverInterrupted()).rejects.toThrow(/^Decision accounting recovery remains pending$/);
    const dialect = new PgDialect();
    const filter = dialect.sqlToQuery(f.filters[0]);
    expect(filter.sql).toContain("statement_timestamp() - interval '120 seconds'");
    expect(filter.sql).toContain('"feature" <>');
    expect(filter.params).toEqual(["running", EXECUTION_DECISION_FEATURE_ID, EXECUTION_DECISION_FEATURE_ID, new Date(80_000).toISOString()]);
    expect(f.order.map(key => dialect.sqlToQuery(key).sql)).toEqual([
      '"decision_invocations"."started_at" asc', '"decision_invocations"."id" asc',
    ]);
    expect(f.execute).toHaveBeenCalledTimes(2);
    expect(dialect.sqlToQuery(f.execute.mock.calls[0][0]).sql).toContain("lock_timeout");
    expect(f.rows.get(decisionInvocations)).toMatchObject({ status: "unknown", errorCode: "interrupted" });
    expect(deps.finish).toHaveBeenCalledWith(f.db, context.companyId, invocation.id, null);
    expect(f.provider).not.toHaveBeenCalled();
  });
});
