import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { agents, userInboxAgentPolicies, type Db } from "@paperclipai/db";
import { describe, expect, it, vi } from "vitest";
import { assertConnectableName, isDedicatedAgent } from "../lib/ordinary-agent.js";
import { fenceActiveCompanyAgentStopsInTransaction } from "../modules/agent-lifecycle/adapters/company-policy.js";
import { purgeAgent } from "../modules/agent-lifecycle/adapters/deletion.js";
import type { LifecycleEffects } from "../modules/agent-lifecycle/adapters/effects.js";
import { deleteAgentDependencies } from "../services/agent-deletion.js";
import { agentService } from "../services/agents.js";
import { headlessIdentityService } from "../services/headless-identity.js";
import { resolveHeadlessActor } from "../services/headless-common.js";
import { inboxAgentPolicyService } from "../services/inbox-agent-policy.js";

// Neither downstream cleanup may run when the retained grant blocks deletion.
vi.mock("../services/issue-thread-interactions.js", () => ({}));
vi.mock("../modules/execution-admission/index.js", () => ({}));
const createHeadless = vi.hoisted(() => vi.fn());
const decide = vi.hoisted(() => vi.fn(async () => ({ allowed: false })));
vi.mock("../services/agent-lifecycle.js", () => ({ createHeadlessAgentInTransaction: createHeadless }));
vi.mock("../services/resource-lifecycle-events.js", () => ({ recordAgentStatusEvent: vi.fn() }));
vi.mock("../services/activity-log.js", () => ({}));
vi.mock("../services/headless-board-events-write.js", () => ({}));
vi.mock("../services/issues.js", () => ({}));
vi.mock("../middleware/logger.js", () => ({ logger: {} }));
vi.mock("../services/authorization.js", () => ({
  authorizationService: () => ({ decide }),
}));

const companyId = "10000000-0000-4000-8000-000000000001";
const id = "20000000-0000-4000-8000-000000000002";
const name = "Private Double";
type HeadlessRequest = Parameters<typeof resolveHeadlessActor>[1];

function agentRow(values: object) {
  return Object.keys(getTableColumns(agents)).map(k => Reflect.get(values, k) ?? null);
}

function database(...responses: (unknown[][] | Error)[]) {
  const calls: { query: string; params: unknown[] }[] = [];
  const tx = drizzle(async (query, params) => {
    calls.push({ query, params });
    const rows = responses.shift();
    if (!rows) throw new Error("Unexpected database operation");
    if (rows instanceof Error) throw rows;
    return { rows };
  }) as unknown as Db;
  return { tx, calls };
}

describe("private headless identities", () => {
  it("denies callers before reading any name, URL key or UUID from the agent directory", async () => {
    const company = [[companyId, "Team", "TEAM", "strict_agent_keys", null]];
    for (const role of ["viewer", "operator", "agent"]) {
      for (const target of [name, "private-double", id, "Unknown"]) {
        const { tx, calls } = database(company, [[companyId, null, false]]);
        Object.assign(tx, { transaction: (work: (db: Db) => unknown) => work(tx) });
        const req = {
          method: "POST", originalUrl: `/api/companies/${companyId}/agents/connect`,
          header: () => undefined,
          actor: role === "agent" ? { type: "agent", companyId, agentId: "other" } : {
            type: "board", source: "session", userId: "caller", companyIds: [companyId],
            memberships: [{ companyId, status: "active", membershipRole: role }],
          },
        } as unknown as HeadlessRequest;
        await expect(headlessIdentityService(tx).connectAgent(req, companyId, { name: target }))
          .rejects.toMatchObject({ status: 403 });
        expect(calls).toHaveLength(role === "agent" ? 0 : role === "viewer" ? 1 : 2);
        for (const { query } of calls) expect(query).toContain('from "companies"');
      }
    }
  });

  it("checks profile policy and scopes before any private identity lookup", async () => {
    for (const policy of ["strict_agent_keys", "delegated_profiles"]) {
      const { tx, calls } = database([[companyId, "Team", "TEAM", policy, null]]);
      const req = {
        actor: { type: "board", source: "session", userId: "caller", companyIds: [companyId] },
        header: (key: string) => key.endsWith("profile") ? name :
          policy === "delegated_profiles" ? JSON.stringify({ actions: ["other.read"] }) : undefined,
      } as unknown as HeadlessRequest;
      await expect(resolveHeadlessActor(tx, req, companyId, { requiredAction: "issues.write" }))
        .rejects.toMatchObject({ status: 403, details: {
          code: policy === "delegated_profiles" ? "scope_denied" : "agent_key_required",
        } });
      expect(calls).toHaveLength(1);
    }
  });

  it("reclaims expired seats under the manager's session before a direct connection takes a seat", async () => {
    vi.stubEnv("PUQI_WORKSPACE", "1");
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
    vi.stubEnv("PAPERCLIP_DEPLOYMENT_EXPOSURE", undefined);
    try {
      const session = [["session", "active"]];
      const { tx, calls } = database(
        [[companyId, "Team", "TEAM", "strict_agent_keys", null]], [[companyId, null, false]],
        session, [["owner"]], [["generation"]], [[companyId]], [[id, "idle"]], [], [], session, [], [],
      );
      Object.assign(tx, {
        transaction: (work: (db: Db) => unknown) => work(tx),
        execute: async () => [{ role: "bproject_app", safe: true }],
      });
      const req = {
        method: "POST", header: () => undefined,
        actor: { type: "board", source: "session", userId: "owner", sessionId: "session", companyIds: [companyId],
          memberships: [{ companyId, status: "active", membershipRole: "owner" }] },
      } as unknown as HeadlessRequest;
      decide.mockResolvedValueOnce({ allowed: true });
      const insert = new Error("reached headless insertion");
      createHeadless.mockRejectedValueOnce(insert);
      const svc = headlessIdentityService(tx, { deploymentMode: "authenticated", deploymentExposure: "private" });
      await expect(svc.connectAgent(req, companyId, { name })).rejects.toBe(insert);
      expect(calls[2].query).toMatch(/from "session".*for share/s);
      expect(calls[3].query).toMatch(/from "company_memberships".*for share/s);
      expect(calls[5].query).toMatch(/from "companies".*for share/s);
      expect(calls[6].query).toMatch(/"expires_at" <= .*order by "agents"\."id" asc for update$/s);
      expect(calls[7].params).toEqual(expect.arrayContaining([companyId, id, "terminated"]));
      expect(calls[10].query).toContain("puqiDouble");
      expect(createHeadless).toHaveBeenCalledWith(tx, expect.objectContaining({ companyId, name }));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("uses both the durable marker and same-company original grant, even after revocation", async () => {
    const { tx, calls } = database([[id]], []);
    expect(await isDedicatedAgent(tx, id)).toBe(true);
    expect(await isDedicatedAgent(tx, companyId)).toBe(false);
    const { query } = calls[0];
    expect(query).toContain(`"agents"."metadata" -> 'puqiDouble'`);
    expect(query).toContain('d.company_id = "agents"."company_id"');
    expect(query).toContain('d.id = "agents"."id" and d.agent_id = "agents"."id"');
    expect(query).not.toMatch(/expires_at|revoked_at|capabilities/);
  });

  it("refuses implicit creation by UUID, name or URL key, preserving ordinary connections", async () => {
    for (const target of [id, name, " PRIVATE-DOUBLE "]) {
      const { tx } = database([[id, name]], []);
      await expect(assertConnectableName(tx, companyId, target)).rejects.toMatchObject({
        status: 404, message: "Agent not found",
      });
    }
    await assertConnectableName(database([[id, name]]).tx, companyId, "Regular");
    await assertConnectableName(database([[id, name]], [[companyId, name]]).tx, companyId, name);
  });

  it("filters native lists, reference lookups, permission changes and key creation at the database boundary", async () => {
    const { tx, calls } = database([], [], [], [], [], []);
    const native = agentService(tx);
    expect(await native.list(companyId, { includeTerminated: true })).toEqual([]);
    expect(await native.orgForCompany(companyId)).toEqual([]);
    expect(await native.getById(id)).toBeNull();
    expect(await native.resolveByReference(companyId, "private-double")).toMatchObject({ agent: null, ambiguous: false });
    expect(await native.updatePermissions(id, { canCreateAgents: true })).toBeNull();
    await expect(native.createApiKey(id, "denied")).rejects.toMatchObject({ status: 404 });
    expect(calls).toHaveLength(6);
    for (const { query } of calls) expect(query).toMatch(/^select .*puqiDouble.*not exists.*"coordination"\."bindings"/s);
  });

  it("releases terminated display names and URL keys but keeps their UUID reserved", async () => {
    const { tx, calls } = database([], [], [[id, name]]);
    await assertConnectableName(tx, companyId, name);
    await assertConnectableName(tx, companyId, "private-double");
    await expect(assertConnectableName(tx, companyId, id)).rejects.toMatchObject({ status: 404 });
    for (const { query, params } of calls) {
      expect(query).toContain('"agents"."status" <>');
      expect(params).toContain("terminated");
    }
    expect(calls[2].query).toContain('or "agents"."id"::text =');
    expect(calls[2].params).toContain(id);
  });

  it("rejects private IDs in an inbox allowlist and filters previously saved entries", async () => {
    const publicId = "30000000-0000-4000-8000-000000000003";
    const policy = { companyId, userId: "reader", mode: "allowlist", allowedAgentIds: [id, publicId] };
    const saved = Object.keys(getTableColumns(userInboxAgentPolicies)).map(k => Reflect.get(policy, k) ?? null);
    const { tx, calls } = database([saved], [[publicId]], [[publicId]]);
    const inbox = inboxAgentPolicyService(tx);
    expect((await inbox.get(companyId, policy.userId)).allowedAgentIds).toEqual([publicId]);
    await expect(inbox.update(companyId, policy.userId, { mode: "allowlist", allowedAgentIds: [id, publicId] }))
      .rejects.toMatchObject({ status: 422, details: { code: "inbox_agent_policy_invalid_agents", invalidAgentIds: [id] } });
    expect(calls).toHaveLength(3);
    for (const { query } of calls.slice(1)) expect(query).toMatch(/from "agents".*puqiDouble.*not exists/s);
  });

  it("stops a purge before destructive cleanup if any binding retains the agent", async () => {
    const { tx, calls } = database([[id]], [[id]]);
    await expect(deleteAgentDependencies(tx, companyId, id)).rejects.toMatchObject({
      status: 409, details: { code: "agent_coordination_history_retained" },
    });
    expect(calls).toHaveLength(2);
    expect(calls[0].query).toContain("for update");
    expect(calls[1].query).toContain('from "coordination"."bindings"');
    expect(calls[1].query).not.toMatch(/expires_at|revoked_at/);
    expect(calls[1].params).toEqual(expect.arrayContaining([companyId, id]));
  });

  it("keeps historical revisions, keys and runs behind the same visibility predicate", async () => {
    const { tx, calls } = database([], [], [], [], [], [], []);
    const native = agentService(tx);
    expect(await native.listConfigRevisions(id)).toEqual([]);
    expect(await native.getConfigRevision(id, companyId)).toBeNull();
    expect(await native.rollbackConfigRevision(id, companyId, {})).toBeNull();
    expect(await native.listKeys(id)).toEqual([]);
    expect(await native.getKeyById(companyId)).toBeNull();
    expect(await native.revokeKey(id, companyId)).toBeNull();
    expect(await native.runningForAgent(id)).toEqual([]);
    for (const { query } of calls) expect(query).toMatch(/in \(select .*from "agents".*puqiDouble.*not exists/s);
  });

  it("maps only the retained binding FK to a conflict when RLS hid the row", async () => {
    const terminated = [agentRow({ id, companyId, name, status: "terminated", lifecycleState: "terminated" })];
    for (const retained of [true, false]) {
      const fk = Object.assign(new Error("foreign key"), { code: "23503",
        constraint_name: retained ? "bindings_company_id_agent_id_agents_company_id_id_fk" : "another_constraint" });
      const { tx } = database(terminated, [], terminated, fk);
      const effects = { transaction: (_db: Db, _company: string, work: (tx: Db) => unknown) => work(tx),
        deleteDependencies: vi.fn() } as unknown as LifecycleEffects;
      const result = purgeAgent(tx, effects, id);
      if (retained) await expect(result).rejects.toMatchObject({
        status: 409, details: { code: "agent_coordination_history_retained" },
      });
      else await expect(result).rejects.not.toMatchObject({ status: 409 });
    }
  });

  it.each(["paused", "archived"] as const)("projects %s synchronously without a heartbeat", async status => {
    const { tx, calls } = database([], [[id, "idle", [], 4, null]], []);
    const effects = { beforeStatusChange: vi.fn(), recordStatus: vi.fn() } as unknown as LifecycleEffects;
    await fenceActiveCompanyAgentStopsInTransaction(tx, effects, companyId, status);
    expect(calls[1].query).toMatch(/puqiDouble.*for update/s);
    expect(calls[2].query).toMatch(/^update "agents".*"lifecycle_version"/);
    expect(calls[2].params).toEqual(expect.arrayContaining([companyId, id, 5, JSON.stringify([`company_${status}`])]));
    expect(calls[2].params.filter(v => v === "paused")).toHaveLength(2);
    expect(effects.recordStatus).toHaveBeenCalledWith(tx, companyId, id, "idle", "paused");
  });
});
