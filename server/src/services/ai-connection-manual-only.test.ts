import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { AiConnectionLoginIntent } from "@paperclipai/shared";
import { assertAiConnectionCreateAccess } from "../routes/ai-connections.js";
import { agentHarnessVerificationService } from "./agent-harness-verification.js";
import { probeAiAccountIdentity } from "./ai-account-identity.js";
import { validateAiApiKey } from "./ai-api-key-test.js";
import { aiConnectionRouterService } from "./ai-connection-router.js";
import { withManagedAiProbe } from "./ai-connection-runtime.js";
import { probeAiConnectionUsage, readUsage } from "./ai-connection-usage.js";
import { aiConnectionService } from "./ai-connections.js";
import { probeCopilotConnection, probeCopilotExecutionTarget } from "./copilot-connection-probe.js";
import { localAiLoginService } from "./local-ai-login.js";
import { listOpenRouterModels } from "./openrouter-models.js";
import { fetchAllQuotaWindows, fetchCompanyQuotaWindows } from "./quota-windows.js";
import { refreshCompanySubscriptions, refreshSubscriptionConnection } from "./subscription-refresh.js";

describe("manual-only AI connections", () => {
  const denied = { status: 409, details: { code: "manual_only" } };
  const target = { companyId: "company", connectionId: "connection", grantId: "grant", userId: "member" };
  const intent: AiConnectionLoginIntent = { provider: "anthropic", method: "subscription", name: "Account",
    ownership: "personal", agentIds: [], allAgents: false };
  const database = vi.fn(() => { throw new Error("local read"); });
  const db = { select: database, update: database, transaction: database } as unknown as Db;
  const request = vi.fn<typeof fetch>().mockRejectedValue(new Error("unexpected network request"));

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
    vi.stubEnv("PAPERCLIP_ADAPTERS", "[]");
    vi.stubEnv("BPROJECT_CARD_RISK_ENABLED", "1");
    vi.stubGlobal("fetch", request);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("parks verification and skips background discovery without claiming a check", async () => {
    const harness = agentHarnessVerificationService(db, {} as Parameters<typeof agentHarnessVerificationService>[1]);
    await expect(harness.verify({ id: "agent" } as Parameters<typeof harness.verify>[0])).resolves.toBe("waiting");
    await refreshCompanySubscriptions(db, target.companyId, target.userId);
    await refreshSubscriptionConnection(db, { ...target, provider: "openai", name: "account", ownerUserId: null, credential: "" }, "id");
    expect(database).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it("checks company and login permissions before returning the deployment policy", async () => {
    const { companyId, userId } = target;
    type Request = Parameters<typeof assertAiConnectionCreateAccess>[1];
    const viewer = { actor: { type: "board", source: "session", userId, companyIds: [companyId],
      memberships: [{ companyId, status: "active", membershipRole: "viewer" }] } } as Request;
    const local = { actor: { type: "board", source: "local_implicit", userId } } as Request;
    await expect(assertAiConnectionCreateAccess(db, viewer, "other", intent)).rejects.toMatchObject({ status: 403 });
    await expect(assertAiConnectionCreateAccess(db, viewer, companyId, intent)).rejects.toMatchObject({ status: 403 });
    await expect(assertAiConnectionCreateAccess(db, local, companyId, intent)).rejects.toMatchObject(denied);
    vi.stubEnv("BPROJECT_MANUAL_ONLY", undefined);
    await expect(assertAiConnectionCreateAccess(db, local, companyId, intent)).resolves.toBe(userId);
  });

  it("keeps local login ownership, expiry and cancellation checks without starting or resuming a login", async () => {
    const { companyId, userId } = target;
    const login = localAiLoginService(db);
    const revoked = { reauthorize: vi.fn().mockRejectedValue({ status: 403 }) } as unknown as Parameters<typeof login.start>[4];
    await expect(login.start(companyId, userId, intent, false, revoked)).rejects.toMatchObject({ status: 403 });
    await expect(login.complete(companyId, userId, "session", intent, revoked)).rejects.toMatchObject({ status: 403 });
    await expect(login.start(companyId, userId, intent, true)).rejects.toMatchObject(denied);
    await expect(login.complete(companyId, userId, "session", intent)).rejects.toMatchObject(denied);
    expect(database).not.toHaveBeenCalled();
    const rows: unknown[] = [];
    const scoped = localAiLoginService({
      select: () => ({ from: () => ({ where: () => rows }) }), transaction: database,
    } as unknown as Db);
    await expect(scoped.check(companyId, userId, intent, "session")).rejects.toMatchObject({ status: 404 });
    await expect(scoped.submitCode(companyId, userId, "session", "")).rejects.toMatchObject({ status: 404 });
    await expect(scoped.cancel(companyId, userId, "session")).rejects.toMatchObject({ status: 404 });
    const attempt = { aiConnection: intent, adapterType: "claude_local", status: "waiting_for_user", expiresAt: new Date(Date.now() + 60_000) };
    rows.push(attempt);
    await expect(scoped.check(companyId, userId, intent, "session")).rejects.toMatchObject(denied);
    await expect(scoped.submitCode(companyId, userId, "session", "")).rejects.toMatchObject(denied);
    attempt.status = "cancelled";
    await expect(scoped.check(companyId, userId, intent, "session")).resolves.toMatchObject({ status: "expired" });
    expect(database).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects direct provider and execution target checks without hiding the policy as a provider error", async () => {
    const runnerTask = vi.fn();
    const remote = { kind: "remote", transport: "sandbox", runnerTask } as unknown as Parameters<typeof probeCopilotExecutionTarget>[1];
    await expect(probeCopilotConnection(db, target.companyId, "")).rejects.toMatchObject(denied);
    await expect(probeCopilotExecutionTarget("", remote)).rejects.toMatchObject(denied);
    await expect(validateAiApiKey("openai", "", request)).rejects.toMatchObject(denied);
    for (const provider of ["anthropic", "openai"] as const) {
      await expect(probeAiAccountIdentity({ provider, method: "subscription" }, "", request)).rejects.toMatchObject(denied);
    }
    await expect(probeAiAccountIdentity({ provider: "openai", method: "api_key" }, "", request))
      .resolves.toMatchObject({ status: "unavailable", errorCode: "unsupported" });
    await expect(fetchAllQuotaWindows()).rejects.toMatchObject(denied);
    expect(database).not.toHaveBeenCalled();
    expect(runnerTask).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it("allows a cached catalog read but never starts or refreshes discovery in manual-only mode", async () => {
    await expect(listOpenRouterModels()).rejects.toMatchObject(denied);
    expect(request).not.toHaveBeenCalled();
    vi.stubEnv("BPROJECT_MANUAL_ONLY", undefined);
    request.mockResolvedValueOnce(Response.json({ data: [] }));
    const loading = listOpenRouterModels(true);
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
    await expect(listOpenRouterModels()).rejects.toMatchObject(denied);
    await expect(loading).resolves.toEqual([]);
    await expect(listOpenRouterModels()).resolves.toEqual([]);
    await expect(listOpenRouterModels(true)).rejects.toMatchObject(denied);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("rejects account checks before credential access, runtime preparation or provider requests", async () => {
    const service = aiConnectionService(db);
    const { companyId, userId, connectionId } = target;
    await expect(service.probeUsage(companyId, userId, connectionId)).rejects.toMatchObject(denied);
    await expect(service.accountIdentity(companyId, userId, connectionId)).rejects.toMatchObject(denied);
    await expect(fetchCompanyQuotaWindows(db, companyId, userId)).rejects.toMatchObject(denied);
    await expect(service.refreshQuotaCredential({} as Parameters<typeof service.refreshQuotaCredential>[0], "", new AbortController().signal))
      .rejects.toMatchObject(denied);
    await expect(probeAiConnectionUsage({ provider: "anthropic", method: "subscription" }, "", { request })).rejects.toMatchObject(denied);
    await expect(readUsage("https://example.invalid", {}, request)).rejects.toMatchObject(denied);
    const probe = vi.fn();
    await expect(withManagedAiProbe(db, { companyId, agentId: "agent", responsibleUserId: userId, adapterType: "claude_local",
      binding: { mode: "responsible_user", provider: "anthropic", method: "subscription" }, config: {} }, probe)).rejects.toMatchObject(denied);
    expect(probe).not.toHaveBeenCalled();
    expect(database).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it("blocks independent callers but leaves local reads and decision authorization intact", async () => {
    const service = aiConnectionService(db);
    await expect(service.selectFastResponse(target)).rejects.toMatchObject(denied);
    await expect(service.selectPromptInjectionPrevention(target)).rejects.toMatchObject(denied);
    await expect(service.selectImageGeneration({ ...target, agentId: "agent" })).rejects.toMatchObject(denied);
    await expect(aiConnectionRouterService(db).resolve({ ...target, poolId: "pool", agentId: "agent",
      adapterType: "paperclip_runner", taskKey: "task" })).rejects.toMatchObject(denied);
    expect(database).not.toHaveBeenCalled();
    await expect(service.selectDecision(target)).rejects.toThrow("local read");
    await expect(service.quotaAccounts(target.companyId, target.userId)).rejects.toThrow("local read");
    vi.stubEnv("BPROJECT_MANUAL_ONLY", undefined);
    await expect(service.probeUsage(target.companyId, target.userId, target.connectionId)).rejects.toThrow("local read");
    expect(request).not.toHaveBeenCalled();
  });
});
