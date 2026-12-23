import { EventEmitter, once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { and, eq, getTableColumns, getTableName, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog, authSessions, authUsers, companyMemberships, companySkills, companySkillSources,
  companySkillVersions, folders, projects, projectSkillSources, caseEvents, heartbeatRuns,
  instanceUserRoles, issueComments, issueDocuments, issues, responsibilities, responsibilityAreas,
  responsibilityDashboardVersions, type Db,
} from "@paperclipai/db";
import { setupLiveEventsWebSocketServer } from "../realtime/live-events-ws.js";
import { activityService } from "../services/activity.js";
import { agentActionAuditService } from "../services/agent-action-audit.js";
import type { AuthorizationActor } from "../services/authorization.js";
import { publishLiveEvent } from "../services/live-events.js";
import { skillAccessService, withSkillActor } from "../services/skill-access.js";

const companyId = "company";
const actor: AuthorizationActor = {
  type: "board", source: "session", userId: "member", sessionId: "session", companyIds: [companyId],
};
const allowedProject = "11111111-1111-4111-8111-111111111111";
const deniedProject = "22222222-2222-4222-8222-222222222222";

vi.mock("../middleware/logger.js", () => ({ logger: { warn: vi.fn(), error: vi.fn() } }));
vi.mock("../services/activity-log.js", () => ({ createActivityDetailsRedactor: async () => (details: unknown) => details }));
vi.mock("../services/execution-projection.js", () => ({}));
vi.mock("../services/queued-comment-delivery.js", () => ({}));
vi.mock("../services/live-run-event-redaction.js", () => ({ createLiveRunEventRedactor: () => vi.fn() }));
vi.mock("../realtime/activity-toast-identity.js", () => ({ createActivityToastIdentity: () => async () => ({}) }));
vi.mock("../services/case-access.js", () => ({}));
vi.mock("../services/authorization.js", () => ({
  issueReadSqlCondition: async () => sql`${issues.visibility} = 'open'`,
  projectReadSqlCondition: async () => sql`${projects.visibility} = 'open'`,
  authorizationService: () => ({
    decide: async ({ resource }: { resource: { projectId: string } }) => ({ allowed: resource.projectId === allowedProject }),
    decideReads: async (_actor: unknown, resources: { projectId: string }[]) =>
      resources.map(({ projectId }) => ({ allowed: projectId === allowedProject })),
  }),
}));

// Exercise the generated predicate, including its recursive query, without a
// server. Use text IDs and canonical JSON in place of PostgreSQL casts.
function harness() {
  const memory = new DatabaseSync(":memory:");
  memory.function("clock_timestamp", () => 1);
  memory.function("regexp", (pattern, value) => Number(new RegExp(String(pattern)).test(String(value))));
  for (const table of [activityLog, authSessions, authUsers, companyMemberships, companySkills,
    companySkillSources, companySkillVersions, folders, projects, projectSkillSources, caseEvents,
    heartbeatRuns, instanceUserRoles, issueComments, issueDocuments, issues, responsibilities,
    responsibilityAreas, responsibilityDashboardVersions]) {
    const columns = Object.values(getTableColumns(table)).map(column => `"${column.name}"`);
    memory.exec(`create table "${getTableName(table)}" (${columns.join(", ")})`);
  }
  const db = drizzle(async (query, params) => {
    // SQLite puts the parentheses around the full UNION, not each arm.
    const statement = memory.prepare(query.replace(/::(text|jsonb|timestamptz|uuid)/g, "").replace(/\$\d+/g, "?")
      .replaceAll(" ~ ", " regexp ")
      .replace("from ((select", "from (select").replace(") union all (select", " union all select")
      .replace('))) "activity_log"', ')) "activity_log"')
      .replace(/to_char\((.*?) at time zone .*?\)/, "$1"));
    return { rows: statement.all(...params).map(row => Object.values(row)) };
  }) as unknown as Db;
  memory.exec(`
    insert into "user" (id) values ('member');
    insert into session (id, user_id, expires_at) values ('session', 'member', 2);
    insert into company_memberships (company_id, principal_type, principal_id, status, membership_role)
      values ('company', 'user', 'member', 'active', 'operator');
    insert into projects (id, company_id, visibility) values
      ('${allowedProject}', 'company', 'open'), ('${deniedProject}', 'company', 'private');
    insert into folders (id, company_id, kind, parent_id, system_key) values
      ('common', 'company', 'skill', null, null), ('outside', 'another', 'skill', null, null),
      ('mine', 'company', 'skill', null, 'my:member'), ('mine-child', 'company', 'skill', 'mine', null),
      ('other', 'company', 'skill', null, 'my:other'), ('other-child', 'company', 'skill', 'other', null),
      ('approved', 'company', 'skill', null, 'project:${allowedProject}'),
      ('nested', 'company', 'skill', 'approved', null), ('leaf', 'company', 'skill', 'nested', null),
      ('blocked', 'company', 'skill', null, 'project:${deniedProject}'),
      ('blocked-child', 'company', 'skill', 'blocked', null), ('routine', 'company', 'routine', null, null);
    insert into activity_log (id, company_id, entity_type, entity_id, details)
      select id, 'company', 'folder', id, '{"kind":"skill"}' from folders where kind = 'skill';
    insert into activity_log (id, company_id, entity_type, entity_id, details) values
      ('project', 'company', 'project', '${allowedProject}', null),
      ('private-project', 'company', 'project', '${deniedProject}', null),
      ('deleted', 'company', 'folder', 'gone', '{"kind":"skill"}'),
      ('ambiguous', 'company', 'folder', 'gone', null),
      ('override', 'company', 'folder', 'other', '{"kind":"routine"}'),
      ('old-path', 'company', 'folder', 'common', '{"kind":"skill","parentId":"other"}'),
      ('routine', 'company', 'folder', 'routine', null),
      ('old-routine', 'company', 'folder', 'deleted-routine', '{"kind":"routine","name":"daily"}'),
      ('unrelated', 'company', 'issue', 'task', null);
  `);
  async function feed(viewer?: AuthorizationActor) {
    const condition = await skillAccessService(db, viewer).activityCondition(companyId);
    return async () => (await db.select({ id: activityLog.id }).from(activityLog)
      .where(and(eq(activityLog.companyId, companyId), condition))).map(row => row.id).sort();
  }
  return { memory, feed, db };
}

describe("skill activity access", () => {
  let h: ReturnType<typeof harness>;
  const native = ["old-routine", "routine", "unrelated"];
  beforeEach(() => {
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
    h = harness();
  });
  afterEach(() => {
    h.memory.close();
    vi.unstubAllEnvs();
  });

  it.each<AuthorizationActor | undefined>([undefined, { type: "none" }, { type: "board", companyIds: ["elsewhere"] }])(
    "denies projects and skill directories without a company actor (%j)", async viewer => {
      const read = await h.feed(viewer);
      expect(await read()).toEqual(native);
    },
  );

  it("uses the current library tree for the request actor, including empty descendants", async () => {
    const read = await withSkillActor(actor, () => h.feed());
    expect(await read()).toEqual([...native, "common", "mine", "mine-child", "approved", "nested", "leaf", "project"].sort());
    h.memory.exec("delete from folders where id = 'leaf'; delete from session");
    expect(await read()).toEqual([...native, "common", "approved", "nested", "project"].sort());
    h.memory.exec("update projects set visibility = 'private'");
    expect(await read()).toEqual([...native, "common"].sort());
  });

  it("keeps safe skill moves but not legacy destinations or orphaned project trees", async () => {
    h.memory.exec(`
      delete from projects;
      insert into company_skills (id, company_id, sharing_scope) values ('shared', 'company', 'company');
      insert into activity_log (id, company_id, entity_type, entity_id, action, details) values
        ('old-move', 'company', 'company_skill', 'shared', 'folder.item_moved', '{"kind":"skill","folderId":"other"}'),
        ('move', 'company', 'company_skill', 'shared', 'folder.item_moved', '{"kind":"skill"}');
    `);
    const read = await h.feed(actor);
    expect(await read()).toEqual([...native, "common", "mine", "mine-child", "move"].sort());
  });

  it("does not grant personal folders to a board key using the member's ID", async () => {
    const read = await h.feed({ ...actor, source: "board_key", keyId: "key" });
    expect(await read()).toEqual([...native, "common", "approved", "nested", "leaf", "project"].sort());
  });

  it("preserves native activity filtering outside manual mode", async () => {
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "0");
    const unscoped = await h.feed();
    expect(await unscoped()).toContain("private-project");
    const scoped = await h.feed(actor);
    expect(await scoped()).toContain("other-child");
    expect(await scoped()).not.toContain("private-project");
  });
});

describe("manual skill history readers", () => {
  let h: ReturnType<typeof harness>;
  const task = "33333333-3333-4333-8333-333333333333";
  const shared = "44444444-4444-4444-8444-444444444444";
  const personal = "55555555-5555-4555-8555-555555555555";
  const restricted = "66666666-6666-4666-8666-666666666666";
  const other: AuthorizationActor = { ...actor, userId: "other", sessionId: "other-session" };
  beforeEach(() => {
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
    h = harness();
    h.memory.exec(`
      insert into "user" (id) values ('other');
      insert into session (id, user_id, expires_at) values ('other-session', 'other', 2);
      insert into company_memberships (company_id, principal_type, principal_id, status, membership_role)
        values ('company', 'user', 'other', 'active', 'operator');
      insert into issues (id, company_id, visibility) values ('${task}', 'company', 'open');
      insert into company_skill_sources (id, company_id, access_scope) values ('${restricted}', 'company', 'projects');
      insert into project_skill_sources (company_id, source_id, project_id) values ('company', '${restricted}', '${deniedProject}');
      insert into company_skills (id, company_id, sharing_scope, source_type, access_source_id) values
        ('${personal}', 'company', 'private', 'managed', null), ('${shared}', 'company', 'company', 'managed', null),
        ('${restricted}', 'company', 'company', 'managed', '${restricted}');
      insert into company_skill_versions (id, company_id, company_skill_id, revision_number, author_user_id)
        values ('first', 'company', '${personal}', 1, 'member');
      delete from activity_log;
      insert into activity_log (id, company_id, actor_type, actor_id, entity_type, entity_id, action, details) values
        ('1', 'company', 'user', 'member', 'issue', '${task}', 'issue.updated', null),
        ('2', 'company', 'agent', 'a', 'project', '${allowedProject}', 'project.created', '{"sourceIssueId":"${task}"}'),
        ('3', 'company', 'agent', 'a', 'company_skill', '${shared}', 'company.skill_created', '{"sourceIssueId":"${task}"}'),
        ('4', 'company', 'user', 'member', 'company_skill', '${personal}', 'company.skill_created', '{"sourceIssueId":"${task}","versionId":"first"}'),
        ('5', 'company', 'agent', 'a', 'company_skill', '${restricted}', 'company.skill_created', '{"sourceIssueId":"${task}"}'),
        ('6', 'company', 'agent', 'a', 'project', '${deniedProject}', 'project.created', '{"sourceIssueId":"${task}"}'),
        ('7', 'company', 'agent', 'a', 'company_skill_comment', 'comment', 'company.skill_comment_created', '{"skillId":"${personal}"}'),
        ('8', 'company', 'agent', 'a', 'company_skill_version', 'version', 'company.skill_version_created', null),
        ('9', 'company', 'agent', 'a', 'folder', 'mine-child', 'folder.created', '{"kind":"skill"}');
      update activity_log set agent_id = 'a' where actor_type = 'agent';
      update activity_log set created_at = '2026-01-01T00:00:0' || id || '.000Z',
        id = '00000000-0000-4000-8000-00000000000' || id;
    `);
  });
  afterEach(() => {
    h.memory.close();
    vi.unstubAllEnvs();
  });

  it.each(["agents", "all"] as const)("filters %s before the audit/CSV cursor and page size", async actorScope => {
    const audit = agentActionAuditService(h.db);
    const list = (cursor?: string) => audit.list({ companyId, actorScope, limit: 1, cursor });
    const first = await withSkillActor(other, () => list());
    expect(first.items.map(row => row.entityId)).toEqual([shared]);
    expect(first.nextCursor).toBeTruthy();
    const next = await withSkillActor(other, () => list(first.nextCursor!));
    expect(next.items.map(row => row.entityId)).toEqual([allowedProject]);
    expect(Boolean(next.nextCursor)).toBe(actorScope === "all");
    const owner = await withSkillActor(actor, () => audit.list({ companyId, actorScope, limit: 200 }));
    expect(owner.items.map(row => row.entityId)).toEqual(actorScope === "all"
      ? ["mine-child", "comment", personal, shared, allowedProject, task]
      : ["mine-child", "comment", shared, allowedProject]);
  });

  it("checks linked creations before the recent limit, with explicit and inferred companies", async () => {
    const service = activityService(h.db);
    const read = async (id?: string) => (await service.forIssue(task, 3, id)).map(row => row.entityId);
    expect(await withSkillActor(actor, () => read(companyId))).toEqual([personal, shared, allowedProject]);
    expect(await withSkillActor(other, () => read())).toEqual([shared, allowedProject, task]);
    expect(await read(companyId)).toEqual([task]);
    h.memory.exec(`update company_skills set sharing_scope = 'private' where id = '${shared}'; delete from session`);
    expect(await withSkillActor(actor, () => read(companyId))).toEqual([allowedProject, task]);
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "0");
    expect(await read()).toEqual([deniedProject, restricted, personal]);
  });

  it("does not grant history from attribution, another company, or an inaccessible source task", async () => {
    const audit = agentActionAuditService(h.db);
    const page = () => audit.list({ companyId, actorScope: "all", dashboardUserId: "member", limit: 1 });
    for (const result of [await page(), await withSkillActor({ ...actor, companyIds: ["elsewhere"] }, page),
      await withSkillActor({ ...actor, sessionId: undefined }, page)]) {
      expect(result.items.map(row => row.entityId)).toEqual([task]);
      expect(result.nextCursor).toBeNull();
    }
    h.memory.exec("update issues set visibility = 'private'");
    const result = await withSkillActor(other, () => audit.list({ companyId, actorScope: "all",
      entityType: "company_skill", limit: 200 }));
    expect(result).toEqual({ items: [], nextCursor: null });
  });

  it("checks each socket, including queued children, legacy folder messages and revoked access", async () => {
    const server = new EventEmitter();
    const ws = setupLiveEventsWebSocketServer(server as never, h.db, { deploymentMode: "authenticated" });
    const connect = (viewer: AuthorizationActor) => {
      const received: string[] = [];
      const socket = Object.assign(new EventEmitter(), {
        readyState: 1,
        send(data: string): void {
          const id = JSON.parse(data).payload.entityId;
          if (id === "end-of-batch") socket.emit("delivered");
          else received.push(id);
        },
      });
      ws.emit("connection", socket as never, { paperclipUpgradeContext: {
        actor: viewer, actorId: viewer.userId, actorType: "board", companyId,
      } } as never);
      return { received, socket };
    };
    const owner = connect(actor);
    const colleague = connect(other);
    const send = (entityType: string, entityId: string, details?: unknown, action = "changed") =>
      publishLiveEvent({ companyId, type: "activity.logged", payload: { entityType, entityId, details, action } });
    // Both queues must reach the marker, even on a cold dynamic import.
    const flush = () => {
      const delivered = Promise.all([once(owner.socket, "delivered"), once(colleague.socket, "delivered")]);
      send("routine", "end-of-batch");
      return delivered;
    };
    try {
      withSkillActor(actor, () => {
        send("company_skill", personal);
        for (const kind of ["comment", "version", "test_input", "test_run"]) {
          send(`company_skill_${kind}`, kind, { skillId: personal });
        }
        send("company_skill_comment", "missing");
        send("company_skill_test_input", "", { skillId: shared });
        send("company_skill", shared, { sourceIssueId: task });
        send("company_skill_version", "hidden", { skillId: restricted });
        send("company_skill_source", restricted);
        send("folder", "mine-child", { kind: "skill" });
        send("folder", "mine", { kind: "routine" });
        send("folder", "gone", { kind: "routine" });
        send("folder", "common", { kind: "skill", path: "legacy" });
        send("company_skill", shared, { folderId: "mine" }, "folder.item_moved");
        send("project", deniedProject);
        send("project", allowedProject);
        send("company_skill_test_run", "allowed", { skillId: shared });
        send("routine", "ordinary");
      });
      await flush();
      const common = ["gone", allowedProject, "allowed", "ordinary"];
      expect(owner.received).toEqual([personal, "comment", "version", "test_input", "test_run", "mine-child", ...common]);
      expect(colleague.received).toEqual(common);
      h.memory.exec("delete from session where id = 'session'");
      send("company_skill_comment", "revoked", { skillId: personal });
      send("folder", "mine-child", { kind: "skill" });
      send("company_skill", shared);
      await flush();
      expect(owner.received.at(-1)).toBe("ordinary");
      expect(colleague.received.at(-1)).toBe(shared);
      vi.stubEnv("BPROJECT_MANUAL_ONLY", "0");
      send("company_skill_version", "native");
      await flush();
      expect(colleague.received.at(-1)).toBe("native");
    } finally {
      owner.socket.emit("close");
      colleague.socket.emit("close");
      ws.close();
    }
  });
});
