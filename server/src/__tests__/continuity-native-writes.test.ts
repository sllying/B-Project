import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { cliAuthChallenges, type Db } from "@paperclipai/db";
import { afterEach, expect, it, vi } from "vitest";
import { adapterRoutes } from "../routes/adapters.js";
import { boardAuthService, hashBearerToken } from "../services/board-auth.js";

// Capture the registered PATCH without opening a socket or changing adapter settings.
const { patch, logActivity } = vi.hoisted(() => ({ patch: vi.fn(), logActivity: vi.fn() }));
vi.mock("express", () => ({ Router: () => ({ patch, get: vi.fn(), post: vi.fn(), delete: vi.fn() }) }));
vi.mock("../adapters/registry.js", () => ({ findServerAdapter: () => ({}) }));
vi.mock("../adapters/plugin-loader.js", () => ({}));
vi.mock("../services/adapter-plugin-store.js", () => ({}));
vi.mock("../services/agent-runner-selection.js", () => ({}));
vi.mock("../services/native-runtime/antigravity-release.js", () => ({}));
vi.mock("../services/adapter-settings.js", () => ({
  adapterSettingsService: (db: Db) => ({
    async setDisabled(_type: string, _disabled: boolean, audit: (tx: Db, settings: { revision: number }) => Promise<void>) {
      await audit(db, { revision: 1 });
      return true;
    },
  }),
}));
vi.mock("../services/settings-visibility.js", () => ({ getHiddenSettings: () => new Set() }));
vi.mock("../services/activity-log.js", () => ({ logActivity }));
vi.mock("../services/agent-lifecycle.js", () => ({}));
vi.mock("../services/authorization.js", () => ({}));
vi.mock("../services/responsibility-privacy.js", () => ({}));
vi.mock("../middleware/logger.js", () => ({ logger: { info: vi.fn() } }));

function database(rows: (query: string, params: unknown[]) => unknown[][]) {
  const db = drizzle.mock();
  const client = db.$client as unknown as object;
  Object.assign(client, {
    begin: (work: (tx: object) => Promise<unknown>) => work(client),
    unsafe(query: string, params: unknown[]) {
      if (query.endsWith("for update")) return Promise.resolve([]);
      return { values: async () => rows(query, params) };
    },
  });
  return db as unknown as Db;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

it.each(["1", "0"])("keeps the adapter audit instance-wide among writable companies (manual=%s)", async mode => {
  vi.stubEnv("BPROJECT_MANUAL_ONLY", mode);
  const db = database(query => {
    expect(query).toContain('from "companies"');
    return query.includes('continuity.is_closed("companies"."id") is false') ? [["open"]] : [["closed"], ["open"]];
  });
  adapterRoutes({ db });
  const handler = patch.mock.calls.find(([path]) => path === "/adapters/:type")![1];
  const actor = { type: "board", source: "session", isInstanceAdmin: true, userId: "admin", companyIds: [] };
  await handler({ actor, params: { type: "adapter" }, body: { disabled: true } }, { json: vi.fn() });
  expect(logActivity.mock.calls.map(([, event]) => event.companyId))
    .toEqual(mode === "1" ? ["open"] : ["closed", "open"]);
});

it.each(["1", "0"])("keeps the owner check and unbound keys on both revocation reads (manual=%s)", async mode => {
  vi.stubEnv("BPROJECT_MANUAL_ONLY", mode);
  const queries: string[] = [];
  const service = boardAuthService(database((query, params) => {
    expect(params).toEqual(["key", "owner"]);
    queries.push(query);
    return [];
  }));
  expect(await service.getBoardApiKeyForUser("key", "owner")).toBeNull();
  expect(await service.revokeBoardApiKey("key", { userId: "owner", revokedVia: "board_api_key_lifecycle" })).toBeNull();
  expect(queries).toHaveLength(2);
  for (const query of queries) {
    expect(query).toContain('"board_api_keys"."user_id" = $2');
    const filter = '"company_id" is null or continuity.is_closed("board_api_keys"."company_id") is false';
    if (mode === "1") expect(query).toContain(filter);
    else expect(query).not.toContain("continuity.");
  }
});

it.each([
  { mode: "1", companyId: "closed", cancel: false },
  { mode: "1", companyId: "open", cancel: true },
  { mode: "1", companyId: null, cancel: true },
  { mode: "0", companyId: "closed", cancel: true },
])("checks the company before CLI cancellation (manual=$mode, company=$companyId)", async ({ mode, companyId, cancel }) => {
  vi.stubEnv("BPROJECT_MANUAL_ONLY", mode);
  const update = vi.fn();
  const row = {
    id: "challenge", secretHash: hashBearerToken("test"), requestedCompanyId: companyId,
    expiresAt: new Date(Date.now() + 60_000),
  };
  const values = Object.keys(getTableColumns(cliAuthChallenges)).map(key => row[key as keyof typeof row] ?? null);
  const filter = '"requested_company_id" is null or continuity.is_closed("cli_auth_challenges"."requested_company_id") is false';
  const service = boardAuthService(database(query => {
    if (query.startsWith("update")) update();
    else if (companyId === "closed" && query.includes(filter)) return [];
    return [values];
  }));
  const cancellation = service.cancelCliAuthChallenge(row.id, "test");
  if (cancel) await expect(cancellation).resolves.toMatchObject({ status: "cancelled" });
  else await expect(cancellation).rejects.toMatchObject({ status: 404 });
  expect(update).toHaveBeenCalledTimes(cancel ? 1 : 0);
});
