import { drizzle } from "drizzle-orm/pg-proxy";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { agents, plugins, pluginCompanySettings, resourceLifecycleEvents, type Db } from "@paperclipai/db";
import type { companySkillService, RuntimeSkillVersionSelection } from "../services/company-skills.js";
import { pluginAgentRuntimeState } from "../services/plugin-agent-runtime-state.js";
import { currentSkillActor, withSkillActor } from "../services/skill-access.js";

type ListSkills = ReturnType<typeof companySkillService>["listRuntimeSkillEntries"];
const mocks = vi.hoisted(() => ({ environment: vi.fn(), list: vi.fn<ListSkills>(), decideReads: vi.fn() }));
vi.mock("../services/environment-skills.js", () => ({ environmentSkillConfig: mocks.environment }));
vi.mock("../services/company-skills.js", () => ({ companySkillService: () => ({ listRuntimeSkillEntries: mocks.list }) }));
vi.mock("../services/authorization.js", () => ({ authorizationService: () => ({ decideReads: mocks.decideReads }) }));
vi.mock("../services/quote-access.js", () => ({}));
vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => ({ get: async () => ({ experimental: { enableBetaSkills: true } }) }),
}));
vi.mock("../services/plugin-agent-connections.js", () => ({ pluginAgentConnectionAssignments: async () => ({}) }));
vi.mock("../services/agent-instructions.js", () => ({
  agentInstructionsService: () => ({ getBundleLocation: async () => ({ rootPath: "/instructions", entryFile: "AGENTS.md" }) }),
}));
vi.mock("../services/agent-instance-secrets.js", () => ({ agentInstanceSecretService: () => ({ read: async () => ({}) }) }));
vi.mock("../lib/agent-records.js", () => ({
  agentRecordQueries: () => ({ listCompanyAgentEligibilityRows: async () => [], normalizeAgentRow: (agent: unknown) => agent }),
}));

const actor = { type: "agent", agentId: "agent", companyId: "company-id", source: "agent_key" } as const;
const selected = { companyId: actor.companyId, skillId: "owner", key: "assigned", runtimeName: "assigned",
  versionId: "pinned", currentVersionId: "latest" };
const pair = { key: "project/hidden", shadowedBy: selected.key };
const config = { paperclipSkillSync: { desiredSkills: [{ key: selected.key, versionId: selected.versionId }] } };

function resolveSkills(...entries: RuntimeSkillVersionSelection[]): ListSkills {
  return async (_companyId, options) => {
    expect(currentSkillActor()).toEqual(actor);
    await options?.selectVersions?.(entries);
    return entries.map(({ key, runtimeName, versionId, currentVersionId }) => ({
      key, runtimeName, versionId, currentVersionId, source: "/withdrawn", missingDetail: "old content",
    }));
  };
}

// Keep the lifecycle revision fixed. The proxy accepts permission checks only
// after the second state read, so checking before the last I/O fails the test.
function runtime(visible: unknown[][]) {
  let reads = 0;
  const tx = { select: () => ({ from: (table: unknown) => ({ where: () => {
    if (table === agents) return { for: async () => [{ lifecycleRequiredPluginIds: ["plugin"], adapterConfig: config,
      adapterType: "paperclip_runner" }] };
    if (table === plugins) return [{ status: "ready", manifestJson: {
      capabilities: ["agents.lifecycle.manage"], resourceLifecycle: ["agent_runtime"],
    } }];
    if (table === pluginCompanySettings) return [];
    if (table === resourceLifecycleEvents) return { orderBy: () => ({ limit: async () => [{ id: 7 }] }) };
    throw new Error("Unexpected state read");
  } }) }) };
  const queries: unknown[][] = [];
  const db = Object.assign(drizzle(async (sql, params) => {
    expect(reads % 2).toBe(0);
    if (sql.includes('from "company_skill_sources"')) return { rows: [["source", "projects"]] };
    if (sql.includes('from "project_skill_sources"')) return { rows: [["source", "project"]] };
    expect(sql).toContain('from "company_skills"');
    expect(sql).toContain('"sharing_scope"');
    expect(sql).toContain('"access_source_id"');
    expect(params).toEqual(expect.arrayContaining([actor.companyId, "company"]));
    queries.push(params);
    return { rows: visible };
  }), {
    transaction: async (read: (transaction: typeof tx) => Promise<unknown>) => {
      const state = await read(tx);
      reads++;
      return state;
    },
  }) as unknown as Db;
  const run = () => withSkillActor({ type: "none" }, () => pluginAgentRuntimeState(db, "plugin", actor.companyId, actor.agentId));
  return { run, queries };
}

beforeEach(() => {
  vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
  mocks.decideReads.mockResolvedValue([{ allowed: false }]);
  mocks.environment.mockResolvedValue({ config, skillKeys: [] });
  mocks.list.mockImplementation(resolveSkills(selected));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

it("recomputes conflicts after a project grant disappears even when the runtime revision is unchanged", async () => {
  mocks.environment.mockResolvedValueOnce({ config, skillKeys: [selected.key], shadowedSkills: [pair] });
  const { run, queries } = runtime([["owner", selected.key, "latest", "pinned"]]);
  const state = await run();
  expect(state?.shadowedSkills).toBeUndefined();
  expect(state?.skills).toHaveLength(1);
  expect(mocks.environment).toHaveBeenCalledTimes(2);
  expect(queries[0]).toEqual(expect.arrayContaining([pair.key, pair.shadowedBy]));
  expect(queries[0]).not.toContain("source");
  expect(mocks.decideReads).toHaveBeenCalledWith(actor, [{ type: "project", companyId: actor.companyId, projectId: "project" }]);
});

it.each([
  ["withdrawn", []],
  ["replaced under the same key", [["replacement", selected.key, "latest", null]]],
  ["missing its pinned version", [["owner", selected.key, "latest", null]]],
  ["on a different current version", [["owner", selected.key, "new", "pinned"]]],
] as const)("discards the entire stale result for a skill %s", async (_reason, rows) => {
  const { run, queries } = runtime(rows.map(row => [...row]));
  mocks.list.mockImplementationOnce(resolveSkills(selected)).mockImplementation(resolveSkills());
  expect((await run())?.skills).toEqual([]);
  expect(mocks.list).toHaveBeenCalledTimes(2);
  expect(queries).toHaveLength(1);
});

it("keeps a renamed skill pinned to its original owner and an authorized conflict", async () => {
  mocks.decideReads.mockResolvedValue([{ allowed: true }]);
  mocks.environment.mockResolvedValue({ config, skillKeys: [selected.key], shadowedSkills: [pair] });
  const { run, queries } = runtime([["owner", "renamed", "latest", "pinned"],
    ["winner", selected.key, "other", null], ["shadowed", pair.key, null, null]]);
  const state = await run();
  expect(state?.shadowedSkills).toEqual([pair]);
  expect(state?.skills[0]?.versionId).toBe("pinned");
  expect(queries).toHaveLength(1);
  expect(queries[0]).toEqual(expect.arrayContaining(["owner", "pinned", "source"]));
});

it.each([null, "latest"])("requires the original key for an unpinned selection with version %s", async versionId => {
  mocks.environment.mockResolvedValue({ config: {}, skillKeys: [] });
  mocks.list.mockImplementation(resolveSkills({ ...selected, versionId, currentVersionId: versionId }));
  const { run } = runtime([["owner", "renamed", versionId, versionId]]);
  await expect(run()).rejects.toMatchObject({ status: 409 });
  const unchanged = runtime([["owner", selected.key, versionId, versionId]]);
  expect((await unchanged.run())?.skills[0]?.key).toBe(selected.key);
});

it("stops at the existing retry limit if the shadowing key is no longer shared", async () => {
  mocks.environment.mockResolvedValue({ config, skillKeys: [selected.key], shadowedSkills: [pair] });
  const { run } = runtime([["owner", "renamed", "latest", "pinned"], ["shadowed", pair.key, null, null]]);
  await expect(run()).rejects.toMatchObject({ status: 409 });
  expect(mocks.list).toHaveBeenCalledTimes(3);
});

it("does no additional authorization work outside manual mode", async () => {
  vi.stubEnv("BPROJECT_MANUAL_ONLY", "0");
  const { run, queries } = runtime([]);
  expect((await run())?.skills).toHaveLength(1);
  expect(mocks.list.mock.calls[0]![1]?.selectVersions).toBeUndefined();
  expect(queries).toHaveLength(0);
});
