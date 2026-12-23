import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { agents, environmentCustomImageTemplates, type Db } from "@paperclipai/db";
import { environmentCustomImageService } from "./environment-custom-images.js";
import {
  ENVIRONMENT_CUSTOM_IMAGE_CONFIG_FINGERPRINT_EXCLUDED_PATHS,
  fingerprintEnvironmentSandboxProviderConfig,
  resolveActiveEnvironmentCustomImageTemplateForRuntime,
} from "./environment-custom-image-runtime.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";

// Stop at the first operation that could resolve provider credentials.
const { runtime, bindings } = vi.hoisted(() => ({
  runtime: vi.fn().mockRejectedValue(new Error("runtime configuration reached")),
  bindings: vi.fn(),
}));
vi.mock("./environment-config.js", () => ({
  parseEnvironmentDriverConfig: (environment: unknown) => environment,
  resolveEnvironmentDriverConfigForRuntime: runtime,
  resolveSandboxProviderSecretRefPaths: async () => [],
  stripSandboxProviderEnvelope: () => ({}),
}));
vi.mock("./secrets.js", () => ({ secretService: () => ({ listBindingCompanyIdsForTarget: bindings }) }));
vi.mock("./environments.js", () => ({ environmentService: () => ({
  getById: async (id: string) => ({ id, driver: "sandbox", config: { provider: "sandbox" } }),
}) }));
vi.mock("./plugin-environment-driver.js", () => ({
  INTERACTIVE_SETUP_WORKER_METHODS: ["environmentCancelInteractiveSetup"],
  resolvePluginExecuteRpcTimeoutMs: () => undefined,
  resolvePluginSandboxProviderDriverByKey: async () => ({
    driver: { supportsInteractiveSetup: true }, plugin: { id: "plugin" },
  }),
}));
vi.mock("./activity-log.js", () => ({}));
vi.mock("./environment-cleanup-notifications.js", () => ({ notifyEnvironmentCleanup: vi.fn() }));
vi.mock("./delivery-work-notifications.js", () => ({ DELIVERY_QUEUES: {}, notifyDeliveryWork: vi.fn() }));

const closed = "10000000-0000-4000-8000-000000000001";
const open = "20000000-0000-4000-8000-000000000002";
const environmentId = "environment";

function fixture(setupRpcCompanyId: unknown, creatorCompanyId?: string) {
  const scope = { environmentId, provider: "sandbox", metadata: { setupRpcCompanyId } };
  const template = {
    ...scope, id: "active", status: "active", templateKind: "snapshot", templateRef: "image",
    createdByAgentId: creatorCompanyId ? "creator" : null, sourceEnvironmentConfigFingerprint: null as string | null,
  };
  const session = {
    ...scope, id: "session", templateId: template.id, status: "waiting_for_user", startedByAgentId: null,
    expiresAt: null as Date | null,
  };
  const execute = vi.fn(async (query: SQL) => {
    const [json] = new PgDialect().sqlToQuery(query).params;
    if (typeof json !== "string") throw new Error("Missing continuity company IDs");
    return (JSON.parse(json) as string[]).map(id => ({ id, closed: id === closed }));
  });
  const templates = vi.fn(async () => [template]);
  const update = vi.fn((table: unknown) => {
    const row = table === environmentCustomImageTemplates ? template : session;
    return { set: (patch: object) => ({ where: () => ({ returning: async () => [{ ...row, ...patch }] }) }) };
  });
  const transaction = vi.fn(async (write: (tx: Db) => Promise<unknown>) => write(db));
  const call = vi.fn();
  const db: Db = {
    execute, update, transaction,
    select: () => ({
      from: (table: unknown) => ({
        where: () => {
          if (table === agents) return Promise.resolve([{ companyId: creatorCompanyId }]);
          if (table === environmentCustomImageTemplates) {
            return Object.assign(Promise.resolve([template]), { orderBy: templates });
          }
          return Object.assign(Promise.resolve([session]), { orderBy: async () => [], limit: async () => [session] });
        },
      }),
    }),
  } as unknown as Db;
  const worker = { call, getWorker: () => ({ supportedMethods: ["environmentCancelInteractiveSetup"] }) };
  const service = environmentCustomImageService(db, { pluginWorkerManager: worker as unknown as PluginWorkerManager });
  const disable = () => service.disableTemplate({ environmentId, deleteProviderTemplate: true });
  return { db, service, disable, execute, update, transaction, call, template, templates, session };
}

describe("custom image provider continuity", () => {
  beforeEach(() => {
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
    bindings.mockResolvedValue([open]);
  });
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  it("blocks a board template's stored company before configuration, revocation or provider deletion", async () => {
    const { disable, execute, call, update } = fixture(`\u00a0${closed}\t`);
    await expect(disable()).rejects.toMatchObject({ status: 403 });
    expect(execute).toHaveBeenCalledOnce();
    expect(bindings).not.toHaveBeenCalled();
    expect(runtime).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
  });

  it("checks the effective binding when a legacy template has no stored company", async () => {
    bindings.mockResolvedValueOnce([closed]);
    await expect(fixture(undefined).disable()).rejects.toMatchObject({ status: 403 });
    expect(runtime).not.toHaveBeenCalled();
  });

  it("checks a session's own company on refresh and fails closed on a missing result", async () => {
    const { service, execute } = fixture(closed);
    execute.mockResolvedValueOnce([]);
    await expect(service.refreshSetupSession({ sessionId: "session" })).rejects.toMatchObject({ status: 503 });
    expect(runtime).not.toHaveBeenCalled();
  });

  it.each([
    { source: "implicit", rpc: closed, creator: open, templateId: null },
    { source: "explicit", rpc: open, creator: closed, templateId: "active" },
  ])("rejects setup on a frozen $source source before configuration or insertion", async ({ rpc, creator, templateId }) => {
    const { service, transaction, call } = fixture(rpc, creator);
    await expect(service.startSetupSession({
      environmentId, templateId, actor: { userId: "operator" }, secretContextCompanyId: open,
    })).rejects.toMatchObject({ status: 403, message: "Forbidden" });
    expect(transaction).not.toHaveBeenCalled();
    expect(runtime).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
  });

  it("rechecks the current promotion target before capturing and leaves the open session cancellable", async () => {
    const { service, session, transaction, call } = fixture(closed);
    session.metadata = { setupRpcCompanyId: open };
    await expect(service.finishSetupSession({ sessionId: session.id })).rejects.toMatchObject({ status: 403 });
    expect(transaction).not.toHaveBeenCalled();
    expect(runtime).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();

    runtime.mockResolvedValueOnce({ driver: "sandbox", config: { provider: session.provider } });
    call.mockResolvedValueOnce({ status: "cancelled" });
    await expect(service.cancelSetupSession({ sessionId: session.id })).resolves.toMatchObject({ status: "cancelled" });
    expect(call).toHaveBeenCalledWith("plugin", "environmentCancelInteractiveSetup",
      expect.objectContaining({ companyId: open }), undefined);
  });

  it("expires a borrower's setup without inheriting the source template's RPC scope", async () => {
    const { service, session, call, templates } = fixture(closed);
    session.metadata = { setupRpcCompanyId: open };
    session.expiresAt = new Date(0);
    runtime.mockResolvedValueOnce({ driver: "sandbox", config: { provider: session.provider } });
    call.mockResolvedValueOnce({ status: "missing" });
    await expect(service.cleanupExpiredSetupSessions()).resolves.toEqual({ scanned: 1, timedOut: 1, failed: 0 });
    expect(templates).not.toHaveBeenCalled();
    expect(call).toHaveBeenCalledOnce();
  });

  it.each([[closed, open], [open, closed]])("guards direct writes for RPC %s and creator %s", async (rpc, creator) => {
    const { service, disable, transaction, update } = fixture(rpc, creator);
    await expect(service.disableTemplate({ environmentId })).rejects.toMatchObject({ status: 403 });
    await expect(disable()).rejects.toMatchObject({ status: 403 });
    await expect(service.relinkActiveTemplate({
      environmentId, companyId: open, actor: { actorId: "operator", actorType: "user" }, confirmBootSourceDrift: true,
    })).rejects.toMatchObject({ status: 403 });
    await expect(service.rollbackTemplate({ environmentId })).rejects.toMatchObject({ status: 403 });
    expect(runtime).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("checks the superseded template too before rolling back an open template", async () => {
    const { service, template, templates, transaction } = fixture(open);
    templates.mockResolvedValueOnce([template]).mockResolvedValueOnce([{
      ...template, id: "previous", status: "superseded", metadata: { setupRpcCompanyId: closed },
    }]);
    await expect(service.rollbackTemplate({ environmentId })).rejects.toMatchObject({ status: 403 });
    expect(transaction).not.toHaveBeenCalled();
  });

  it.each([open, "instance", null])("allows a local write with scope %s and an open creator", async rpc => {
    const { service, update } = fixture(rpc, open);
    await expect(service.disableTemplate({ environmentId })).resolves.toMatchObject({ id: "active", status: "revoked" });
    expect(update).toHaveBeenCalledOnce();
    expect(bindings).not.toHaveBeenCalled();
    expect(runtime).not.toHaveBeenCalled();
  });

  it("avoids a capture that cannot replace another provider's active template", async () => {
    const { service, session, template, transaction } = fixture(open);
    template.provider = "different";
    await expect(service.finishSetupSession({ sessionId: session.id })).rejects.toMatchObject({ status: 409 });
    expect(transaction).not.toHaveBeenCalled();
    expect(runtime).not.toHaveBeenCalled();
  });

  it("allows read-only use and config saves without restamping a frozen template", async () => {
    const { db, service, template, execute, update } = fixture(closed);
    const config = { provider: template.provider, reuseLease: false, image: "base" };
    const previous = { driver: "sandbox" as const, config };
    template.sourceEnvironmentConfigFingerprint = fingerprintEnvironmentSandboxProviderConfig(config, {
      excludePaths: ENVIRONMENT_CUSTOM_IMAGE_CONFIG_FINGERPRINT_EXCLUDED_PATHS,
    });
    await expect(service.getActiveTemplate({ environmentId })).resolves.toMatchObject({ id: template.id });
    await expect(resolveActiveEnvironmentCustomImageTemplateForRuntime(db, {
      environmentId, baseConfig: config, runtimeConfig: config, readOnly: true,
    })).resolves.toMatchObject({ snapshot: template.templateRef });
    const save = (patch: Record<string, unknown>) => service.reconcileActiveTemplateForConfigChange({
      environmentId, previous, next: { ...previous, config: { ...config, ...patch } },
    });
    await expect(save({ timeoutMs: 5000 })).resolves.toEqual({ action: "none" });
    expect(execute).not.toHaveBeenCalled();
    await expect(save({ region: "other" })).resolves.toMatchObject({ action: "detached" });
    expect(update).not.toHaveBeenCalled();
  });

  it.each([
    { stored: "instance", expected: null, fallback: false },
    { stored: open, expected: open, fallback: false },
    { stored: null, expected: open, fallback: true },
    { stored: " ", expected: open, fallback: true },
    { stored: [closed], expected: open, fallback: true },
  ])("preserves provider resolution for $stored", async ({ stored, expected, fallback }) => {
    const { disable, execute } = fixture(stored);
    await expect(disable()).rejects.toThrow("runtime configuration reached");
    expect(bindings).toHaveBeenCalledTimes(fallback ? 1 : 0);
    expect(execute).toHaveBeenCalledTimes(expected ? 1 : 0);
    expect(runtime.mock.calls[0]?.[1]).toBe(expected);
  });
});
