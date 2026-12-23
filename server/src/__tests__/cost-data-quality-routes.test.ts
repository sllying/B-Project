import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { costRoutes } from "../routes/costs.js";
import { errorHandler } from "../middleware/error-handler.js";
import { forbidden } from "../errors.js";
import { fetchProviderDailyCosts, importProviderDailyCosts } from "../services/provider-billing-import.js";

const mocks = vi.hoisted(() => ({
  report: vi.fn(), retry: vi.fn(), decide: vi.fn(), canManage: vi.fn(),
  owner: vi.fn(), budget: vi.fn(), resolve: vi.fn(), repair: vi.fn(), probe: vi.fn(), record: vi.fn(),
  mutation: vi.fn(), recoveryDb: {}, recoverReceipt: vi.fn(), recovery: vi.fn(),
}));
vi.mock("@paperclipai/db", async importOriginal => ({
  ...await importOriginal<typeof import("@paperclipai/db")>(),
  withDedicatedDbConnection: (_db: Db, work: (dedicated: Db) => unknown) => work(mocks.recoveryDb as Db),
}));
vi.mock("../services/owner-authorization.js", async importOriginal => ({
  ...await importOriginal<typeof import("../services/owner-authorization.js")>(), assertOwnerGrant: mocks.owner,
}));
vi.mock("../services/subscription-refresh.js", () => ({ refreshCompanySubscriptions: mocks.probe }));
vi.mock("../services/subscription-report.js", () => ({
  subscriptionCostReport: (_db: Db, _companyId: string, actor: { readOnly: boolean }) => ({ canRefresh: !actor.readOnly }),
}));
vi.mock("../services/quota-windows.js", () => ({ fetchCompanyQuotaWindows: mocks.probe }));
vi.mock("../services/subscriptions.js", () => ({ subscriptionService: () => ({ updatePrice: mocks.record, merge: mocks.record }) }));
vi.mock("../services/attention-receipts.js", () => ({ attentionHandledFor: vi.fn(), attentionHandledDetails: vi.fn() }));
vi.mock("../services/budgets.js", () => ({
  withBudgetMutation: async (db: Db, company: string, target: unknown,
    work: (writer: unknown, tx: Db) => Promise<unknown>, authorize: (tx: Db) => Promise<void>) =>
    db.transaction(async transaction => {
      const tx = transaction as unknown as Db;
      mocks.mutation(company, target);
      await authorize(tx);
      return work({ upsertPolicy: (...args: unknown[]) => mocks.budget(tx, ...args), resolveIncident: mocks.resolve }, tx);
    }),
}));
vi.mock("../services/cost-data-quality.js", () => ({ costDataQualityReport: mocks.report }));
vi.mock("../routes/ai-connections.js", () => ({ canManageAiConnections: mocks.canManage }));
vi.mock("../services/index.js", () => ({
  heartbeatService: () => ({ recoverLegacyAccountingReceipt: mocks.recoverReceipt }),
  costService: () => ({ createEvent: mocks.record }), financeService: () => ({ createEvent: mocks.record }),
  budgetService: () => ({ upsertPolicy: mocks.budget, resolveIncident: mocks.resolve }),
  companyService: () => ({ getById: () => ({ id: companyId }) }), agentService: () => ({ getById: () => ({ id: runId, companyId }) }),
  issueService: () => ({}), accessService: () => ({ decide: mocks.decide }),
}));
vi.mock("../services/accounting-integrity.js", () => ({
  accountingIntegrityService: (db: Db, _hooks: unknown, recover: (company: string, run: string) => Promise<boolean>) => ({
    retry: async (company: string, run: string, actor: string) => {
      mocks.recovery(db);
      await recover(company, run);
      return mocks.retry(company, run, actor);
    },
    repair: mocks.repair,
  }),
}));
vi.mock("../services/billing-reconciliation.js", () => ({ billingReconciliationService: () => ({ importInvoice: mocks.record, adjust: mocks.record }) }));
const companyId = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";
const path = `/api/companies/${companyId}/costs`;
const tx = { control: true };
function app(type: "board" | "agent" = "board", role = "member", overrides: Partial<Express.Request["actor"]> = {}) {
  const instance = express(); instance.use(express.json());
  instance.use((req, _res, next) => {
    req.actor = type === "board" ? { type, source: "session", sessionId: "session", userId: "alice", companyIds: [companyId],
      memberships: [{ companyId, status: "active", membershipRole: role }], ...overrides } : { type, agentId: runId, companyId };
    next();
  });
  const db = { transaction: (work: (transaction: typeof tx) => unknown) => work(tx) };
  instance.use("/api", costRoutes(db as unknown as Db)); instance.use(errorHandler); return instance;
}
afterEach(() => vi.unstubAllEnvs());
beforeEach(() => {
  vi.clearAllMocks(); mocks.decide.mockResolvedValue({ allowed: true });
  mocks.report.mockResolvedValue({ events: [], runs: [] }); mocks.retry.mockResolvedValue({ accounted: false });
});
describe("cost details and accounting retry authorization", () => {
  it("allows cost readers, makes viewers read-only, and does not query connection-management permissions", async () => {
    expect((await request(app()).get(`${path}/data-quality?period=all`)).status).toBe(200);
    expect(mocks.report).toHaveBeenLastCalledWith(expect.anything(), companyId, true, { allTime: true });
    expect((await request(app("board", "viewer")).get(`${path}/data-quality`)).status).toBe(200);
    expect(mocks.report).toHaveBeenLastCalledWith(expect.anything(), companyId, false, undefined);
    expect(mocks.canManage).not.toHaveBeenCalled();
  });
  it("rejects agents, foreign companies, invalid date bounds and denied cost visibility before reading details", async () => {
    expect((await request(app("agent")).get(`${path}/data-quality`)).status).toBe(403);
    expect((await request(app()).get("/api/companies/other/costs/data-quality")).status).toBe(403);
    for (const query of ["from=invalid", "from=2026-10-09&to=2026-10-01", "period=all&from=2026-10-01"]) {
      expect((await request(app()).get(`${path}/data-quality?${query}`)).status).toBe(400);
    }
    mocks.decide.mockResolvedValue({ allowed: false });
    expect((await request(app()).get(`${path}/data-quality`)).status).toBe(403);
    expect(mocks.report).not.toHaveBeenCalled();
  });
  it("passes authorized retry to the existing audited accounting service without executing agents", async () => {
    const response = await request(app()).post(`${path}/retry-accounting`).send({ runId });
    expect(response.status).toBe(200); expect(response.body).toEqual({ accounted: false });
    expect(mocks.retry).toHaveBeenCalledExactlyOnceWith(companyId, runId, "alice");
  });
  it("rejects viewers, agents, cross-company requests, malformed IDs and denied cost visibility before retrying", async () => {
    expect((await request(app("board", "viewer")).post(`${path}/retry-accounting`).send({ runId })).status).toBe(403);
    expect((await request(app("agent")).post(`${path}/retry-accounting`).send({ runId })).status).toBe(403);
    expect((await request(app()).post("/api/companies/other/costs/retry-accounting").send({ runId })).status).toBe(403);
    expect((await request(app()).post(`${path}/retry-accounting`).send({ runId: "bad" })).status).toBe(400);
    mocks.decide.mockResolvedValue({ allowed: false });
    expect((await request(app()).post(`${path}/retry-accounting`).send({ runId })).status).toBe(403);
    expect(mocks.retry).not.toHaveBeenCalled();
  });
});

describe("manual-only cost controls", () => {
  const company = `/api/companies/${companyId}`;
  const accounting = `${company}/accounting`;
  const monthly = { budgetMonthlyCents: 500 };
  const provider = {
    provider: "openai" as const, secretId: runId, accountId: "org", scopeIds: ["project"], from: "2025-01-01", to: "2025-01-02",
  };
  beforeEach(() => {
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
    mocks.owner.mockResolvedValue(undefined);
  });

  it("requires a personal session and live owner grants for every budget and recovery entry", async () => {
    for (const actor of [{ source: "board_key" as const, isInstanceAdmin: true }, { authorizingUserId: "other" }, { sessionId: null }]) {
      await request(app("board", "owner", actor)).patch(`${company}/budgets`).send(monthly).expect(403);
    }
    expect(mocks.owner).not.toHaveBeenCalled();
    mocks.owner.mockRejectedValue(forbidden());
    const client = request(app("board", "admin", { isInstanceAdmin: true }));
    await client.patch(`${company}/budgets`).send(monthly).expect(403);
    await client.patch(`/api/agents/${runId}/budgets`).send(monthly).expect(403);
    await client.post(`${company}/budgets/policies`).send({ scopeType: "company", scopeId: companyId, amount: 0 }).expect(403);
    await client.post(`${company}/budget-incidents/${runId}/resolve`).send({ action: "raise_budget_and_resume", amount: 500 }).expect(403);
    await client.post(`${path}/retry-accounting`).send({ runId }).expect(403);
    await client.post(`${accounting}/retry`).send({ runId }).expect(403);
    await client.post(`${accounting}/repair`).send({ fingerprint: "a".repeat(64), reason: "inspect" }).expect(403);
    expect(mocks.owner).toHaveBeenCalledTimes(7);
    for (const fn of [mocks.budget, mocks.resolve, mocks.retry, mocks.repair]) expect(fn).not.toHaveBeenCalled();
    await client.get(`${path}/data-quality`).expect(200);
    expect(mocks.report).toHaveBeenCalledWith(expect.anything(), companyId, false, undefined);
    await request(app("board", "owner")).get(`${path}/data-quality`).expect(200);
    expect(mocks.report).toHaveBeenLastCalledWith(expect.anything(), companyId, false, undefined);
  });

  it("writes the policy on the checked transaction and keeps the original retry authorization", async () => {
    const client = request(app("board", "owner"));
    await client.patch(`${company}/budgets`).send(monthly).expect(200);
    expect(mocks.mutation).toHaveBeenCalledExactlyOnceWith(companyId, { scopeType: "company", scopeId: companyId });
    expect(mocks.owner).toHaveBeenCalledWith(tx, companyId, { sessionId: "session", userId: "alice" }, "manage");
    expect(mocks.budget).toHaveBeenCalledWith(tx, companyId, expect.objectContaining({ scopeId: companyId, amount: 500 }), "alice");
    await client.post(`${company}/budget-incidents/${runId}/resolve`).send({ action: "keep_paused" }).expect(200);
    expect(mocks.mutation).toHaveBeenLastCalledWith(companyId, { incidentId: runId });
    expect(mocks.resolve).toHaveBeenCalledOnce();
    await client.post(`${path}/retry-accounting`).send({ runId }).expect(200);
    expect(mocks.recovery).toHaveBeenCalledExactlyOnceWith(mocks.recoveryDb);
    expect(mocks.recoverReceipt).toHaveBeenCalledExactlyOnceWith(companyId, runId, mocks.recoveryDb);
    mocks.decide.mockResolvedValue({ allowed: false });
    await client.post(`${path}/retry-accounting`).send({ runId }).expect(403);
    await client.post(`${accounting}/retry`).send({ runId }).expect(403);
    await client.post(`${accounting}/repair`).send({ fingerprint: "a".repeat(64), reason: "inspect" }).expect(403);
    expect(mocks.retry).toHaveBeenCalledExactlyOnceWith(companyId, runId, "alice");
    expect(mocks.repair).not.toHaveBeenCalled();
  });

  it("rejects even owner-supplied costs, prices, invoices and adjustments and never starts provider probes", async () => {
    const client = request(app("board", "owner"));
    const occurredAt = "2025-01-01T00:00:00Z";
    await client.post(`${company}/cost-events`).send({ agentId: runId, provider: "p", model: "m", costCents: 1, occurredAt }).expect(403);
    await client.post(`${company}/finance-events`).send({ eventKind: "inference_charge", biller: "p", amountCents: 1, occurredAt }).expect(403);
    await client.post(`${accounting}/invoices`).send({
      biller: "p", externalId: "i", currency: "USD", lines: [{ externalId: "l", amountCents: 1, occurredAt }],
    }).expect(403);
    await client.post(`${accounting}/events/${runId}/adjustments`).send({
      idempotencyKey: "a", expectedCents: 1, correctedCents: 0, reason: "edit", pricing: { source: "operator" },
    }).expect(403);
    await client.patch(`${path}/subscriptions/${runId}`).send({
      expectedRevision: 0, plan: "Plan", amountCents: 1, currency: "USD", cadence: "month", status: "active",
    }).expect(403);
    await client.post(`${path}/subscriptions/${runId}/link`).send({ targetId: companyId, expectedRevision: 0, targetRevision: 0 }).expect(403);
    await client.get(`${path}/subscriptions`).expect(200, { canRefresh: false });
    for (const response of [
      await client.post(`${path}/subscriptions/refresh`).expect(409),
      await client.get(`${path}/quota-windows`).expect(409),
      await client.post(`${accounting}/provider-costs/import`).send(provider).expect(409),
    ]) expect(response.body.code).toBe("manual_only");
    expect(mocks.record).not.toHaveBeenCalled();
    expect(mocks.probe).not.toHaveBeenCalled();
  });

  it("blocks direct imports before looking up credentials or fetching a page", async () => {
    const select = vi.fn(), fetcher = vi.fn();
    await expect(importProviderDailyCosts({ select } as unknown as Db, companyId, provider, "alice", fetcher)).rejects.toMatchObject({ status: 409 });
    await expect(fetchProviderDailyCosts(provider, "", fetcher)).rejects.toMatchObject({ status: 409 });
    expect(select).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });
});
