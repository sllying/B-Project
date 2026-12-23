import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { getTableColumns, type Table } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { coordinationBindings, coordinationCards, coordinationFacts, coordinationReceipts } from "@paperclipai/db";
import {
  coordinationBindingSchema, coordinationCommandSchema, coordinationFactSchema, type CoordinationCard, type CoordinationCommand,
} from "@paperclipai/shared";
import { checkBinding, type Binding } from "../services/coordination/binding-policy.js";
import { bindingsBoard, bindingsCommand, releaseExpiredDoubles, requireBinding } from "../services/coordination/bindings.js";
import { invisible, type BoardIssue, type CoordinationContext, type Member } from "../services/coordination/context.js";
import { privateBoard, privateCommand, privateFacts, privateNotes } from "../services/coordination/private.js";
import { checkExcerpt } from "../services/coordination/private-notes.js";
import {
  canReviewIssue, factVisible, isFactReviewer, projectFact, requireReviewer, type Fact,
} from "../services/coordination/private-policy.js";
import { executeOnce, requestHash } from "../services/coordination/receipts.js";

const createHeadless = vi.hoisted(() => vi.fn());
vi.mock("../services/agent-lifecycle.js", () => ({ createHeadlessAgentInTransaction: createHeadless }));
vi.mock("../services/resource-lifecycle-events.js", () => ({ recordAgentStatusEvent: vi.fn() }));

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const companyId = uuid(1), issueId = uuid(2), lineId = uuid(3), noteId = uuid(4), conversationId = uuid(5);
const agentId = uuid(6), bindingId = uuid(7), factId = uuid(8);
const now = new Date("2026-01-01T00:00:00.000Z");
const later = new Date(now.getTime() + 60_000);
const author: Member = { role: "operator", userId: "writer", generation: uuid(10) };
const reviewer: Member = { role: "operator", userId: "review", generation: uuid(11) };
const manager: Member = { role: "admin", userId: "manager", generation: uuid(12) };
const generations = { writer: author.generation, review: reviewer.generation };
const binding: Binding = {
  companyId, id: bindingId, userId: author.userId, membershipGeneration: author.generation,
  grantedByUserId: manager.userId, position: "采购", role: "use", agentId, issueId,
  revokedAt: null, expiresAt: later, createdAt: now, updatedAt: now, version: 1,
};
const target = { issueId, lineId, lineVersion: 4, expectedVersion: 3 };
const proposal = {
  action: "proposeFact", ...target, noteId, conversationId, fact: "请核实采购数量变更", audienceUserIds: [reviewer.userId],
} satisfies CoordinationCommand;
const note = {
  action: "addNote", expectedVersion: 0, agentId: null, bindingId: null, conversationId, content: "仅本人笔记", remindAt: null,
} satisfies CoordinationCommand;
const fact: Fact = {
  companyId, id: factId, version: 1, issueId, lineId, lineVersion: 4, cardVersion: 3,
  authorUserId: author.userId, noteId, requestId: null, generations, status: "pending",
  fact: proposal.fact, audienceUserIds: proposal.audienceUserIds, reviewedAt: null, reviewedByUserId: null,
  reason: null, createdAt: now, updatedAt: now,
};
const card = {
  id: uuid(9), companyId, issueId, version: 3, status: "active", generations, executorUserId: author.userId,
  spec: {
    ownerUserId: author.userId, reviewerUserId: reviewer.userId, executorUserId: author.userId,
    audienceUserIds: [reviewer.userId], inputs: [{ lineId, version: 4 }], bindingId: null,
  },
};

function row(table: Table, record: object) {
  return Object.keys(getTableColumns(table)).map((key) => Reflect.get(record, key) ?? null);
}

// Generate real Drizzle statements against a deterministic, in-memory result
// queue. No database URL, account, model, or provider is involved.
function context(member: Member, ...results: unknown[][][]) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const deadlines: Date[] = [];
  const viewerDeadlines: Date[] = [];
  const acceptedIssues: string[] = [];
  const db = drizzle(async (sql, params) => {
    calls.push({ sql, params });
    const rows = results.shift();
    assert.ok(rows, "Unexpected query or mutation");
    return { rows };
  });
  const ctx: CoordinationContext = {
    ...member, member, companyId, tx: db as unknown as CoordinationContext["tx"],
    viewerRevision: "a".repeat(64), now: async () => now,
    get accessExpiresAt() {
      return viewerDeadlines.length ? new Date(Math.min(...viewerDeadlines.map(Number))).toISOString() : null;
    },
    validUntil(date, visible = false) {
      if (date) deadlines.push(date);
      if (date && visible) viewerDeadlines.push(date);
    },
    fork() {
      const local: Array<() => void> = [];
      return {
        ...ctx,
        validUntil: (date, visible) => local.push(() => ctx.validUntil(date, visible)),
        async issue(id, write, user = ctx.member) {
          const issue = await ctx.issue(id, write, user);
          local.push(() => acceptedIssues.push(user.userId));
          return issue;
        },
        accept() { for (const apply of local.splice(0)) apply(); },
      };
    },
    memberFor: async (id) => {
      const current = [member, author, reviewer, manager].find((item) => item.userId === id);
      if (!current) throw invisible();
      return current;
    },
    issue: async (id) => {
      if (id !== issueId) throw invisible();
      return { id, companyId, status: "in_progress" } as BoardIssue;
    },
  };
  return { ctx, calls, deadlines, acceptedIssues };
}

describe("one named position and delegation at a time", () => {
  it("never unions two people's roles, companies, tasks or Agents, including re-entry", () => {
    const scope = { companyId, member: author, roles: ["use"], issueId, agentId };
    checkBinding(binding, scope, now);
    checkBinding({ ...binding, issueId: null, agentId: null }, { ...scope, agentId: null }, now);
    for (const patch of [
      { member: manager }, { member: { ...author, generation: uuid(44) } }, { issueId: uuid(45) },
      { companyId: uuid(46) }, { agentId: uuid(47) }, { agentId: null }, { roles: ["backup"] },
    ]) assert.throws(() => checkBinding(binding, { ...scope, ...patch }, now), { status: 404 });
    assert.throws(() => checkBinding(binding, scope, later), { status: 404 });
    assert.throws(() => checkBinding({ ...binding, revokedAt: now }, scope, now), { status: 404 });
  });

  it("locks the real Agent, registers expiry and rejects a paused Agent or unauthorized grant", async () => {
    const get = (status: string) => context(author, [row(coordinationBindings, binding)],
      [[agentId, companyId, null, "采购", status, "ready"]]);
    const current = get("idle");
    await requireBinding(current.ctx, bindingId, author, issueId, ["use"], agentId);
    assert.deepEqual(current.deadlines, [later]);
    assert.equal(current.ctx.accessExpiresAt, later.toISOString());
    assert.ok(current.calls.every((q) => q.sql.includes("for share") && q.params.includes(companyId)));
    await assert.rejects(requireBinding(get("paused").ctx, bindingId, author, issueId, ["use"], agentId), { status: 404 });
    await assert.rejects(bindingsCommand(current.ctx, { action: "revokeBinding", bindingId, expectedVersion: 1 }), { status: 404 });
  });

  it("allows several people on the same position, without restoring an old grant or creating an Agent", async () => {
    const human = { ...binding, agentId: null, role: "primary" };
    const backup = { ...human, id: uuid(30), userId: reviewer.userId, membershipGeneration: reviewer.generation, role: "backup" };
    const other = { ...human, id: uuid(31), position: "核验", role: "assist" };
    const old = { ...human, id: uuid(32), membershipGeneration: uuid(33) };
    const roster = context(manager, [human, backup, other, old].map((item) => row(coordinationBindings, item)),
      [[bindingId, 1], [backup.id, 1], [other.id, 1]]);
    const result = await bindingsBoard(roster.ctx);
    assert.deepEqual(roster.deadlines, []);
    assert.equal(roster.ctx.accessExpiresAt, null);
    assert.deepEqual(result.map((item) => item.userId), ["writer", "review", "writer"]);
    assert.ok(result.every((item) => !("membershipGeneration" in item) && item.canRevoke));
    assert.ok(roster.calls[1].params.every((value) => value !== old.id));
    const bind = { action: "bind", expectedVersion: 0, agentId: null, userId: author.userId, position: "采购",
      issueId, role: "primary", expiresAt: later.toISOString() } satisfies CoordinationCommand;
    const granted = context(manager, [], [], [[bindingId, 1]]);
    assert.deepEqual(await bindingsCommand(granted.ctx, bind), { targetId: bindingId, version: 1 });
    assert.deepEqual(granted.deadlines, [later]);
    assert.equal(granted.ctx.accessExpiresAt, null);
    assert.equal(granted.calls.some((q) => q.sql.includes('"agents"')), false);
    await assert.rejects(bindingsCommand(context(manager, [], [[bindingId]]).ctx, bind), { status: 409 });
    await assert.rejects(bindingsCommand(context(manager, []).ctx, { ...bind, expiresAt: now.toISOString() }), { status: 422 });
  });

  it("waits in a stable shared lock order and retains only the viewer's visible deadline", async () => {
    const mine = { ...binding, agentId: null };
    const peer = { ...mine, id: uuid(30), userId: reviewer.userId, membershipGeneration: reviewer.generation,
      expiresAt: new Date(now.getTime() + 1) };
    const rows = [peer, mine].map((item) => row(coordinationBindings, item));
    const roster = context(author, rows, [[peer.id, 1], [bindingId, 1]]);
    assert.equal((await bindingsBoard(roster.ctx)).length, 2);
    assert.match(roster.calls[1].sql, /order by .*"issue_id" asc, .*"id" asc for share$/);
    assert.deepEqual(roster.deadlines, [later]);
    assert.equal(roster.ctx.accessExpiresAt, later.toISOString());
    const hidden = context(author, rows, [[peer.id, 2], [bindingId, 1]]);
    assert.deepEqual((await bindingsBoard(hidden.ctx)).map(({ id }) => id), [bindingId]);
    assert.deepEqual(hidden.acceptedIssues, [author.userId]);
    const expiredDuringLock = context(author, rows, [[peer.id, 1], [bindingId, 1]]);
    expiredDuringLock.ctx.now = async () => expiredDuringLock.calls.length === 2 ? peer.expiresAt : now;
    assert.deepEqual((await bindingsBoard(expiredDuringLock.ctx)).map(({ id }) => id), [bindingId]);
    assert.deepEqual(expiredDuringLock.acceptedIssues, [author.userId]);
    const delegated = context(manager, [row(coordinationBindings, mine)]);
    await requireBinding(delegated.ctx, bindingId, author, issueId, ["use"], null);
    assert.deepEqual(delegated.deadlines, [later]);
    assert.equal(delegated.ctx.accessExpiresAt, null);
  });

  it("revokes a stale binding under a version lock and cannot replay a revoked grant", async () => {
    const revoke = { action: "revokeBinding", bindingId, expectedVersion: 1 } satisfies CoordinationCommand;
    const expired = row(coordinationBindings, { ...binding, expiresAt: now, userId: "departed" });
    const removal = context(manager, [[issueId]], [expired], [[bindingId, 2]]);
    assert.deepEqual(await bindingsCommand(removal.ctx, revoke), { targetId: bindingId, version: 2 });
    assert.match(removal.calls[1].sql, /for update/);
    await assert.rejects(bindingsCommand(context(manager, [[issueId]], [expired]).ctx,
      { ...revoke, expectedVersion: 2 }), { status: 412 });
    const old = context(manager, [row(coordinationBindings, { ...binding, revokedAt: now, version: 2 })]);
    await assert.rejects(bindingsCommand(old.ctx, {
      action: "bind", expectedVersion: 0, agentId, userId: author.userId, issueId, position: "采购",
      role: "use", expiresAt: later.toISOString(),
    }, { targetId: bindingId, version: 1 }), { status: 404 });
  });
});

describe("Puqi employee doubles", () => {
  const double = { name: "岗位助手", instructions: "整理交接事项\n列出待核对内容" };
  const bind = {
    action: "bind", expectedVersion: 0, userId: author.userId, position: binding.position,
    role: "primary", issueId: null, agentId: null, expiresAt: later.toISOString(), double,
  } satisfies CoordinationCommand;
  const grant = { ...binding, id: agentId, role: "primary", issueId: null } satisfies Binding;
  const current = [row(coordinationBindings, grant)];
  const agent = [[agentId, companyId, null, double.name, "idle", "ready", double.instructions]];

  beforeEach(() => {
    vi.stubEnv("PUQI_WORKSPACE", "1");
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
    vi.stubEnv("PAPERCLIP_DEPLOYMENT_MODE", "authenticated");
    vi.stubEnv("PAPERCLIP_DEPLOYMENT_EXPOSURE", "private");
    createHeadless.mockReset().mockResolvedValue({ id: agentId });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("accepts only a bounded profile on a new company-wide primary grant", () => {
    assert.deepEqual(coordinationCommandSchema.parse({ ...bind,
      double: { name: " 岗位助手 ", instructions: " " + double.instructions } }), bind);
    assert.ok(coordinationCommandSchema.safeParse({ ...bind,
      double: { name: "人".repeat(64), instructions: "事".repeat(1200) } }).success);
    for (const patch of [
      { issueId }, { agentId }, { role: "use" }, { expectedVersion: 1 }, { double: null },
      { double: { ...double, name: " " } }, { double: { ...double, instructions: "\n" } },
      { double: { ...double, name: "人".repeat(65) } }, { double: { ...double, instructions: "事".repeat(1201) } },
      { double: { ...double, adapterConfig: {} } },
    ]) assert.equal(coordinationCommandSchema.safeParse({ ...bind, ...patch }).success, false);
  });

  it("requires the private manual workspace, a manager, a current employee and an active company without a hire gate", async () => {
    for (const [key, value] of [
      ["PUQI_WORKSPACE", "0"], ["BPROJECT_MANUAL_ONLY", "0"],
      ["PAPERCLIP_DEPLOYMENT_MODE", "local_trusted"], ["PAPERCLIP_DEPLOYMENT_EXPOSURE", "public"],
    ]) {
      const previous = process.env[key];
      vi.stubEnv(key, value);
      await assert.rejects(bindingsCommand(context(manager).ctx, bind), { status: 404 });
      assert.deepEqual(await bindingsBoard(context(author, current).ctx), []);
      vi.stubEnv(key, previous);
    }
    await assert.rejects(bindingsCommand(context(author).ctx, bind), { status: 404 });
    await assert.rejects(bindingsCommand(context(manager).ctx, { ...bind, userId: "absent" }), { status: 404 });
    const viewer = context(manager).ctx;
    viewer.memberFor = async () => ({ ...author, role: "viewer" });
    await assert.rejects(bindingsCommand(viewer, bind), { status: 404 });
    await assert.rejects(bindingsCommand(context(manager, [], [], []).ctx, bind), { status: 404 });
    await assert.rejects(bindingsCommand(context(manager, [], [], [[true]]).ctx, bind), { status: 409 });
    assert.equal(createHeadless.mock.calls.length, 0);
  });

  it("creates the headless identity and the sole binding on the same connection, including for self", async () => {
    for (const member of [author, manager]) {
      const { ctx, calls } = context(manager, [], [], [[false]], [], [[agentId]], [[agentId, 1]]);
      vi.stubEnv("PAPERCLIP_DEPLOYMENT_EXPOSURE", undefined);
      ctx.deployment = { deploymentMode: "authenticated", deploymentExposure: "private" };
      const result = await bindingsCommand(ctx, { ...bind, userId: member.userId });
      assert.deepEqual(result, { targetId: agentId, version: 1 });
      const [tx, input] = createHeadless.mock.calls.at(-1)!;
      assert.equal(tx, ctx.tx);
      assert.deepEqual(input, { companyId, name: double.name, role: "general", createdByUserId: manager.userId });
      assert.match(calls[0].sql, /pg_advisory_xact_lock/);
      assert.ok(calls[1].params.includes(member.generation));
      assert.match(calls[2].sql, /"companies".*"status".*for share/);
      assert.match(calls[3].sql, /^select .*from "agents".*"coordination"\."bindings".*order by "agents"\."id" asc for update$/s);
      assert.match(calls[3].sql, /"agent_id" = .*"id".*"revoked_at" is not null.*"expires_at" <=/s);
      assert.ok(calls[3].params.includes(companyId) && calls[3].params.includes("terminated"));
      assert.match(calls[4].sql, /^update "agents".*"lifecycle_state"/);
      for (const value of ["idle", "ready", companyId, double.instructions, JSON.stringify({ puqiDouble: true }),
        JSON.stringify({ canCreateAgents: false, canCreateSkills: false })]) assert.ok(calls[4].params.includes(value));
      assert.match(calls[5].sql, /^insert into "coordination"."bindings"/);
      assert.equal(calls[5].params.filter((value) => value === agentId).length, 2);
      assert.ok(calls[5].params.includes(member.generation));
    }
    vi.stubEnv("PAPERCLIP_DEPLOYMENT_EXPOSURE", "private");
    const duplicate = context(manager, [], [[agentId]]);
    await assert.rejects(bindingsCommand(duplicate.ctx, { ...bind, double: { ...double, name: "另一个名字" } }), { status: 409 });
    assert.match(duplicate.calls[1].sql, /"agent_id" = .*"id"/);
    assert.equal(createHeadless.mock.calls.length, 2);
  });

  it("releases a stale seat before the next headless insertion and never cleans up from a read-only session", async () => {
    const replacement = uuid(25);
    for (const stale of [{ expiresAt: now, revokedAt: null }, { expiresAt: later, revokedAt: now }]) {
      const { ctx } = context(manager);
      let occupied = true;
      const ids = [agentId, uuid(26)];
      let locked = false;
      ctx.tx = drizzle(async (query, params) => {
        if (query.includes('from "companies"')) return { rows: [[false]] };
        if (query.startsWith("select") && query.includes('from "agents"')) {
          assert.ok(params.includes(companyId));
          assert.match(query, /"agent_id" = .*"id".*"revoked_at" is not null.*"expires_at" <= clock_timestamp\(\)/s);
          assert.match(query, /order by "agents"\."id" asc for update$/);
          locked = !!stale.revokedAt || stale.expiresAt <= now;
          return { rows: locked ? ids.map(id => [id, "idle"]) : [] };
        }
        if (query.startsWith('update "agents"') && params.includes("terminated")) {
          assert.ok(locked);
          assert.deepEqual(params.slice(-3), [companyId, ...ids]);
          assert.match(query, /"lifecycle_version" = "agents"\."lifecycle_version" \+ 1/);
          occupied = false;
          return { rows: [] };
        }
        if (query.startsWith('update "agents"')) return { rows: [[replacement]] };
        if (query.startsWith('insert into "coordination"."bindings"')) return { rows: [[replacement, 1]] };
        return { rows: [] };
      }) as unknown as CoordinationContext["tx"];
      createHeadless.mockImplementationOnce(async tx => {
        assert.equal(tx, ctx.tx);
        assert.equal(occupied, false, "execution_agent_limit would reject a second seat");
        occupied = true;
        return { id: replacement };
      });
      assert.deepEqual(await bindingsCommand(ctx, bind), { targetId: replacement, version: 1 });
    }
    const cleanup = context(manager, []);
    await releaseExpiredDoubles({ ...cleanup.ctx, readOnly: true });
    await releaseExpiredDoubles(context(author).ctx);
    assert.equal(cleanup.calls.length, 0);
    await releaseExpiredDoubles(cleanup.ctx);
    assert.equal(cleanup.calls.length, 1);
  });

  it("replays the recorded grant under live locks and excludes the reserved Agent from ordinary grants", async () => {
    const receipt = [row(coordinationReceipts, {
      companyId, membershipGeneration: manager.generation, requestHash: requestHash(bind),
      id: uuid(70), targetId: agentId, version: 1,
    })];
    async function replay(ctx: CoordinationContext) {
      return executeOnce(ctx, bind, "double-1", async (saved) => {
        const result = await bindingsCommand(ctx, bind, saved);
        assert.ok(result);
        return result;
      });
    }
    const retry = context(manager, [], receipt, current, agent);
    assert.deepEqual(await replay(retry.ctx), { id: uuid(70), replayed: true });
    assert.ok(retry.calls.slice(2).every((q) => q.sql.includes("for share") && q.params.includes(companyId)));
    await assert.rejects(replay(context(manager, [], receipt,
      [row(coordinationBindings, { ...grant, revokedAt: now })]).ctx), { status: 404 });
    await assert.rejects(replay(context(manager, [], receipt, current, []).ctx), { status: 404 });
    const reuse = context(manager, []);
    const { double: _profile, ...ordinary } = bind;
    await assert.rejects(bindingsCommand(reuse.ctx, { ...ordinary, agentId, userId: reviewer.userId }), { status: 404 });
    assert.match(reuse.calls[0].sql, /puqiDouble.*not exists.*"coordination"\."bindings".*d\.id = "agents"\."id"/s);
    assert.equal(createHeadless.mock.calls.length, 0);
  });

  it("projects only to the grantee and managers and keeps private notes tied to the exact live grant", async () => {
    for (const member of [author, manager]) {
      const read = context(member, current, [[agentId]], agent, [[agentId, 1]]);
      const [item] = await bindingsBoard(read.ctx);
      assert.deepEqual(coordinationBindingSchema.parse(item).double, double);
      assert.equal(item.canRevoke, member === manager);
      assert.ok(!("metadata" in item));
      assert.deepEqual(read.deadlines, [later]);
      assert.equal(read.ctx.accessExpiresAt, member === author ? later.toISOString() : null);
    }
    assert.deepEqual(await bindingsBoard(context(reviewer, current).ctx), []);
    await assert.rejects(requireBinding(context(reviewer, current).ctx, grant.id, author, issueId, ["primary"], agentId),
      { status: 404 });
    assert.deepEqual(await bindingsBoard(context({ ...author, generation: uuid(72) }, current).ctx), []);
    assert.deepEqual(await bindingsBoard(context(author, current, [[agentId]], agent, []).ctx), []);
    const channel = { ...note, agentId, bindingId: grant.id };
    const mine = context(author, [[null]], current, agent, [], [], [[noteId, 1]]);
    assert.deepEqual(await privateCommand(mine.ctx, channel), { targetId: noteId, version: 1 });
    assert.match(mine.calls.at(-1)!.sql, /^insert into "coordination"."notes"/);
    await assert.rejects(privateCommand(context(manager, []).ctx, channel), { status: 404 });
    await assert.rejects(privateCommand(context(author, [[null]], current).ctx,
      { ...channel, agentId: uuid(71) }), { status: 404 });
    const revoke = context(manager, [[null]], current, [[grant.id, 2]], [[agentId, "idle"]], [], []);
    assert.deepEqual(await bindingsCommand(revoke.ctx, { action: "revokeBinding", bindingId: grant.id, expectedVersion: 1 }),
      { targetId: grant.id, version: 2 });
    assert.match(revoke.calls[3].sql, /from "agents".*order by "agents"\."id" asc for update$/s);
    assert.match(revoke.calls[4].sql, /^update "agents".*"lifecycle_state".*"lifecycle_version"/s);
    assert.ok([companyId, agentId, "terminated"].every(value => revoke.calls[4].params.includes(value)));
    assert.match(revoke.calls[5].sql, /^update "agent_api_keys".*"revoked_at"/s);
    const revoked = row(coordinationBindings, { ...grant, version: 2, revokedAt: now });
    const replay = context(manager, [[null]], [revoked], []);
    const saved = { targetId: grant.id, version: 2 };
    assert.deepEqual(await bindingsCommand(replay.ctx,
      { action: "revokeBinding", bindingId: grant.id, expectedVersion: 1 }, saved), saved);
    assert.match(replay.calls[2].sql, /from "agents".*for update$/s);
    assert.equal(replay.calls.length, 3);
    await assert.rejects(privateCommand(context(author, [[null]],
      [row(coordinationBindings, { ...grant, version: 2, revokedAt: now })]).ctx, channel), { status: 404 });
  });
});

describe("private notes and explicit, versioned fact proposals", () => {
  function append(ctx: CoordinationContext, input: Extract<CoordinationCommand, { action: "addNote" }>, key: string) {
    return executeOnce(ctx, input, key, async (replay) => {
      const result = await privateCommand(ctx, input, replay);
      assert.ok(result);
      return result;
    });
  }

  it("replays the original append by its own target, checking identity and the original base", async () => {
    const initial = { ...note, previousNoteId: null };
    const first = context(author, [], [], [], [], [[noteId, 1]], [[uuid(48)]]);
    const run = (ctx: CoordinationContext) => append(ctx, initial, "note-1");
    assert.equal((await run(first.ctx)).replayed, false);
    assert.deepEqual(first.calls.filter((q) => q.params.includes(note.content)).map((q) => q.sql.split(" ")[2]),
      ['"coordination"."notes"']);
    const receipt = [row(coordinationReceipts, {
      companyId, membershipGeneration: author.generation, requestHash: requestHash(initial),
      targetId: noteId, id: uuid(48), version: 1,
    })];
    // The target may no longer be the latest note. Replay must query only
    // that saved id, never compare the original base against today's notes.
    const retry = context(author, [], receipt, [[null, null]]);
    assert.deepEqual(await run(retry.ctx), { id: uuid(48), replayed: true });
    assert.deepEqual(retry.calls[2].params, [companyId, author.userId, author.generation, conversationId, noteId]);
    assert.doesNotMatch(retry.calls[2].sql, /order by|"content"/);
    assert.equal(retry.calls.length, 3);
    for (const changed of [note, { ...note, previousNoteId: noteId }]) {
      await assert.rejects(append(context(author, [], receipt).ctx, changed, "note-1"), { status: 409 });
    }
    await assert.rejects(run(context(author, [], receipt, []).ctx), { status: 404 });
    await assert.rejects(run(context({ ...author, generation: uuid(49) }, [], receipt).ctx), { status: 404 });
  });

  it("serializes two devices with different keys before reading the same private conversation", async () => {
    // Let the real Drizzle queries contend at the conversation lock. Only
    // release that lock to the second transaction after the first settles.
    const lock = JSON.stringify(["coordination.note", companyId, author.userId, author.generation, conversationId]);
    let tail = Promise.resolve();
    let latest = noteId;
    let writes = 0, receipts = 0;
    function device(key: string) {
      const { ctx } = context(author);
      const done = Promise.withResolvers<void>();
      let locked = false;
      ctx.tx = drizzle(async (query, params) => {
        if (query.includes("pg_advisory_xact_lock")) {
          if (params[0] === lock) {
            const prior = tail;
            tail = done.promise;
            await prior;
            locked = true;
          }
          return { rows: [] };
        }
        if (query.includes('from "coordination"."receipts"')) return { rows: [] };
        assert.ok(locked);
        if (query.includes('from "coordination"."notes"')) {
          assert.deepEqual(params.slice(0, 4), [companyId, author.userId, author.generation, conversationId]);
          assert.match(query, /order by .*"created_at" desc, .*"id" desc limit /);
          assert.doesNotMatch(query, /"content"/);
          return { rows: [[null, null, latest, now]] };
        }
        if (query.startsWith('insert into "coordination"."notes"')) {
          writes++;
          latest = uuid(50);
          assert.ok(params.includes(new Date(now.getTime() + 1).toISOString()));
          return { rows: [[latest, 1]] };
        }
        assert.match(query, /^insert into "coordination"\."receipts"/);
        assert.ok(!params.includes(noteId) && !params.includes(note.content));
        receipts++;
        return { rows: [[uuid(51)]] };
      }) as unknown as CoordinationContext["tx"];
      return append(ctx, { ...note, previousNoteId: noteId }, key).finally(() => done.resolve());
    }
    const results = await Promise.allSettled([device("device-1"), device("device-2")]);
    assert.equal(writes, 1);
    assert.equal(receipts, 1);
    const success = results.find((result) => result.status === "fulfilled");
    const failure = results.find((result) => result.status === "rejected");
    assert.deepEqual(success?.value, { id: uuid(51), replayed: false });
    assert.equal(failure?.reason.status, 409);
    assert.equal(failure?.reason.message, "会话笔记版本不一致，请刷新核对后再保存");
  });

  it("rejects stale bases and channel switches, but still orders unguarded legacy appends after a lock wait", async () => {
    const latest = [[null, null, noteId, later]];
    for (const previousNoteId of [null, uuid(52)]) {
      await assert.rejects(privateCommand(context(author, [], latest).ctx, { ...note, previousNoteId }), { status: 409 });
    }
    await assert.rejects(privateCommand(context(author, [], []).ctx, { ...note, previousNoteId: noteId }), { status: 409 });
    await assert.rejects(privateCommand(context(author, [], [[agentId, bindingId, noteId, later]]).ctx,
      { ...note, previousNoteId: noteId }), { status: 409 });
    const legacy = context(author, [], latest, [[uuid(53), 1]]);
    assert.deepEqual(await privateCommand(legacy.ctx, note), { targetId: uuid(53), version: 1 });
    assert.ok(legacy.calls[2].params.includes(new Date(later.getTime() + 1).toISOString()));
  });

  it("restricts even admin reads to personal rows and rejects a channel switch or missing binding", async () => {
    const { ctx, calls } = context(manager, [[null, null]], []);
    assert.deepEqual(await privateNotes(ctx), []);
    for (const { params } of calls) assert.deepEqual(params, [companyId, manager.userId, manager.generation]);
    assert.equal(coordinationCommandSchema.safeParse({ ...note, agentId }).success, false);
    await assert.rejects(privateCommand(context(author, [], [[agentId, bindingId]]).ctx, note), { status: 409 });
    const lost = context(author, [[agentId, bindingId]], [], []);
    assert.deepEqual(await privateNotes(lost.ctx), []);
    assert.ok(lost.calls.at(-1)?.sql.includes('"binding_id" is null'));
  });

  it("denies cross-task reuse and rechecks the exact Agent binding before private reads or replay", async () => {
    const channel = [[agentId, bindingId]];
    const wrongTask = context(author, [row(coordinationCards, card)], channel, [[uuid(39)]]);
    await assert.rejects(privateCommand(wrongTask.ctx, proposal), { status: 404 });
    assert.ok(!wrongTask.calls.some((q) => q.sql.includes('"content"')));
    const continuation = { ...note, agentId, bindingId, previousNoteId: noteId };
    const authorized = context(author, [[issueId]], [row(coordinationBindings, binding)],
      [[agentId, companyId, null, "采购", "active", "ready"]], [], [[agentId, bindingId, noteId, now]], [[uuid(54), 1]]);
    const result = { targetId: uuid(54), version: 1 };
    assert.deepEqual(await privateCommand(authorized.ctx, continuation), result);
    const revoked = context(author, [[issueId]], [row(coordinationBindings, { ...binding, revokedAt: now })]);
    await assert.rejects(privateCommand(revoked.ctx, continuation, result), { status: 404 });
    const mine = context(author, channel, [[issueId]], [row(coordinationBindings, binding)],
      [[agentId, companyId, null, "采购", "active", "ready"]],
      [[agentId, bindingId, noteId, 1, conversationId, note.content, null, now]]);
    const [saved] = await privateNotes(mine.ctx);
    assert.equal(saved.content, note.content);
    assert.deepEqual([saved.agentId, saved.bindingId, saved.conversationId], [agentId, bindingId, conversationId]);
    assert.deepEqual(mine.deadlines, [later]);
    assert.equal(mine.ctx.accessExpiresAt, later.toISOString());
    const filtered = context(author, channel, [[issueId]], [row(coordinationBindings, binding)],
      [[agentId, companyId, null, "采购", "active", "ready"]], []);
    assert.deepEqual(await privateNotes(filtered.ctx), []);
    assert.deepEqual(filtered.acceptedIssues, []);
    assert.deepEqual(filtered.deadlines, []);
  });

  it("cannot select someone else's note, a mismatched conversation, another task or an unintended recipient", async () => {
    const locked = [row(coordinationCards, card)];
    const { ctx, calls } = context(author, locked, []);
    await assert.rejects(privateCommand(ctx, proposal), { status: 404 });
    assert.deepEqual(calls[1].params, [companyId, author.userId, author.generation, noteId, conversationId]);
    assert.ok(!calls[1].sql.includes('"content"'));
    await assert.rejects(privateCommand(context(author).ctx, { ...proposal, issueId: uuid(30) }), { status: 404 });
    const outsider = context(author, locked, [[null, null]], [[note.content]]);
    await assert.rejects(privateCommand(outsider.ctx, { ...proposal, audienceUserIds: ["review", "manager"] }), { status: 404 });
    await assert.rejects(privateCommand(context(author, locked, [[null, null]], [[note.content]]).ctx,
      { ...proposal, audienceUserIds: ["writer"] }), { status: 422 });
  });

  it("blocks copying a private note through a direct command, without exposing it in the error", async () => {
    const source = "ＡＢＣ 原文，不能照搬";
    const copy = { ...proposal, fact: "摘录 abc原文不能照搬。" };
    const { ctx, calls } = context(author, [row(coordinationCards, card)], [[null, null]], [[source]]);
    await assert.rejects(privateCommand(ctx, copy), { status: 422, message: /单独概括/ });
    assert.ok(calls.every((q) => !q.sql.startsWith("insert") && !q.params.includes(source)));
    assert.throws(() => checkExcerpt("2000", "２，０００"), { status: 422 });
    checkExcerpt("2000", "请再次核对 2000 件的数量");
  });

  it("requires a unique authorized line and live card, input and P1 versions before creating a single pending fact", async () => {
    const locked = [row(coordinationCards, card)];
    const attempt = (...extra: unknown[][][]) => context(author, locked, [[null, null]], [[note.content]], ...extra);
    const stale = { status: 412 };
    await assert.rejects(privateCommand(attempt().ctx, { ...proposal, expectedVersion: 2 }), stale);
    await assert.rejects(privateCommand(attempt().ctx, { ...proposal, lineVersion: 3 }), stale);
    await assert.rejects(privateCommand(attempt().ctx, { ...proposal, lineId: "other" }), { status: 422 });
    await assert.rejects(privateCommand(attempt([[uuid(80)]], [[lineId, 5]]).ctx, proposal), stale);
    await assert.rejects(privateCommand(attempt([[uuid(80)]], []).ctx, proposal), { status: 422 });
    await assert.rejects(privateCommand(attempt([], [[factId]]).ctx, proposal), { status: 409 });
    const success = attempt([[uuid(80)]], [[lineId, 4]], [], [[factId, 1]]);
    assert.deepEqual(await privateCommand(success.ctx, proposal), { targetId: factId, version: 1 });
    const writes = success.calls.filter((q) => /^(insert|update)/.test(q.sql));
    assert.equal(writes.length, 1);
    assert.match(writes[0].sql, /^insert into "coordination"."facts"/);
    assert.ok(writes[0].params.includes(proposal.fact));
    assert.ok(!writes[0].params.includes(conversationId));
  });

  it("shares only the approved excerpt, prevents self-review and denies former or incidental readers", async () => {
    assert.equal(factVisible(fact, manager), false);
    assert.equal(factVisible(fact, { ...reviewer, generation: uuid(26) }), false);
    assert.equal(isFactReviewer(fact, card.spec, author), false);
    assert.throws(() => requireReviewer({ reviewerUserId: "writer", ownerUserId: "writer" }, "writer", ["writer"]), { status: 409 });
    assert.throws(() => projectFact(fact, manager, false), { status: 404 });
    const read = context(reviewer, [row(coordinationCards, card)], [row(coordinationFacts, fact)], []);
    const [result] = await privateFacts(read.ctx, issueId, true);
    assert.equal(result.canReview, true);
    assert.equal(result.canReturn, true);
    assert.deepEqual(read.acceptedIssues, []);
    assert.equal(result.fact, proposal.fact);
    assert.deepEqual(coordinationFactSchema.parse(result), result);
    assert.ok(!read.calls.some((q) => q.sql.includes('"notes"')));
  });

  it("separates awaiting review from my review and removes stale P1 targets from both queues", async () => {
    const cards: CoordinationCard[] = [{
      id: card.id, issueId, version: card.version, createdAt: now.toISOString(), status: "active", goalId: uuid(50),
      ownerUserId: card.spec.ownerUserId, reviewerUserId: card.spec.reviewerUserId, executorUserId: card.executorUserId,
      claimedAt: null, lastProgressAt: null, nextCheckinAt: later.toISOString(), finalDeadlineAt: later.toISOString(),
      actions: ["reviewFact", "proposeFact"], managementOnly: false,
    }];
    const queue = (member: Member, version: number, requestId: string | null = null, frozen = generations) =>
      privateBoard(context(member, [
        [factId, issueId, 3, author.userId, lineId, 4, fact.audienceUserIds, frozen, requestId],
      ], [row(coordinationCards, card)]).ctx, cards, [{
        id: issueId, title: "", identifier: null, goalId: null, quoteFinalized: false,
        quoteLines: [{ id: lineId, lineNo: 1, version }],
      }]);
    assert.equal((await queue(reviewer, 4)).todo[0].targetId, factId);
    assert.deepEqual((await queue(reviewer, 4, null, { ...generations, writer: uuid(61) })).todo, []);
    assert.equal((await queue(author, 4)).waiting[0].targetId, factId);
    for (const member of [author, reviewer]) assert.deepEqual(await queue(member, 5), { todo: [], waiting: [] });
    assert.deepEqual(await queue(manager, 4), { todo: [], waiting: [] });
    cards[0].version++;
    assert.deepEqual(await queue(reviewer, 4), { todo: [], waiting: [] });
    assert.equal((await queue(reviewer, 5, uuid(51))).todo[0].targetId, factId);
    cards[0].version--;
    cards[0].actions = ["takeover"];
    assert.deepEqual(await queue(reviewer, 4), { todo: [], waiting: [] });
    assert.deepEqual(await queue(reviewer, 5, uuid(51)), { todo: [], waiting: [] });
    cards[0].actions = ["proposeFact"];
    assert.deepEqual(await queue(reviewer, 4), { todo: [], waiting: [] });
    cards[0].actions = [];
    assert.deepEqual(await queue(reviewer, 4), { todo: [], waiting: [] });
    cards[0].managementOnly = true;
    cards[0].actions = ["propose"];
    assert.deepEqual(await queue(author, 4), { todo: [], waiting: [] });
  });

  it("uses the native review command's status, checkout, execution and write gates", async () => {
    const open = { status: "in_progress", checkoutRunId: null, executionRunId: null, claimTokenHash: null };
    assert.equal(canReviewIssue(open), true);
    const command = {
      action: "reviewFact", issueId, expectedVersion: 3, factId, factVersion: 1,
      decision: "return", reason: "核对了采购确认单",
    } satisfies CoordinationCommand;
    for (const change of [{ status: "done" }, { status: "cancelled" }, { status: "unknown" },
      { checkoutRunId: uuid(91) }, { executionRunId: uuid(92) }, { claimTokenHash: "claimed" }]) {
      assert.equal(canReviewIssue({ ...open, ...change }), false);
      const blocked = context(reviewer, [row(coordinationCards, card)]);
      blocked.ctx.issue = async () => ({ id: issueId, companyId, ...open, ...change } as BoardIssue);
      await assert.rejects(privateCommand(blocked.ctx, command), { status: 409 });
    }
    const denied = context(reviewer);
    denied.ctx.issue = async (_id, write) => {
      assert.equal(write, true);
      throw invisible();
    };
    await assert.rejects(privateCommand(denied.ctx, command), { status: 404 });
    assert.equal(denied.calls.length, 0);
    const read = context(reviewer, [row(coordinationCards, card)], [row(coordinationFacts, fact)], []);
    const [result] = await privateFacts(read.ctx, issueId, false);
    assert.equal(result.canReview, false);
    assert.equal(result.canReturn, false);
    assert.equal(result.fact, fact.fact);
    const same = { ownerUserId: author.userId, reviewerUserId: author.userId };
    assert.throws(() => requireReviewer(same, author.userId), { status: 409 });
    assert.equal(requireReviewer(card.spec, reviewer.userId), author.userId);
  });

  it("isolates preview checks from the viewer's grants and probes each frozen audience only once", async () => {
    const items = [fact, { ...fact, id: uuid(64) }, { ...fact, id: uuid(65), generations: { ...generations, writer: uuid(66) } }];
    const read = context(reviewer, [row(coordinationCards, card)], items.map((item) => row(coordinationFacts, item)), []);
    const checked: string[] = [];
    const issue = read.ctx.issue;
    read.ctx.issue = async (id, write, member = read.ctx.member) => {
      assert.ok(!write);
      checked.push(member.userId);
      return issue(id, write, member);
    };
    const results = await privateFacts(read.ctx, issueId, true);
    assert.deepEqual(results.map((item) => item.canReview), [true, true, false]);
    assert.deepEqual(results.map((item) => item.canReturn), [true, true, false]);
    assert.deepEqual(checked, [reviewer.userId, author.userId]);
    assert.deepEqual(read.acceptedIssues, []);
  });

  it("keeps a late answer reviewable across independent revisions, but pins the current command and stable line", async () => {
    const current = [row(coordinationCards, { ...card, version: 5 })];
    const late = [row(coordinationFacts, { ...fact, requestId: uuid(51), noteId: null })];
    const original = [[generations]];
    const verify = {
      action: "reviewFact", issueId, expectedVersion: 5, factId, factVersion: 1,
      decision: "verify", reason: "核对了不同答复及有效行",
    } satisfies CoordinationCommand;
    const pending = context(reviewer, current, late, [[uuid(80)]], [[lineId, 4]]);
    const [item] = await privateFacts(pending.ctx, issueId, true);
    assert.ok(item.canReview && item.canReturn);
    assert.equal(item.cardVersion, 3);
    assert.ok(!("requestId" in item));
    const success = context(reviewer, current, late, original, [[uuid(80)]], [[lineId, 4]], [[factId, 2]]);
    assert.deepEqual(await privateCommand(success.ctx, verify), { targetId: factId, version: 2 });
    assert.ok(success.calls[2].params.includes(uuid(51)));
    await assert.rejects(privateCommand(context(reviewer, current).ctx,
      { ...verify, expectedVersion: 3 }), { status: 412 });
    await assert.rejects(privateCommand(context(reviewer, current, late, original, [[uuid(80)]], [[lineId, 5]]).ctx,
      verify), { status: 412 });
    const oldNote = context(reviewer, current, [row(coordinationFacts, fact)]);
    await assert.rejects(privateCommand(oldNote.ctx, { ...verify, decision: "return" }), { status: 412 });
  });

  it("allows only an existing reviewer to return a blocking answer after departure or line expiry", async () => {
    const current = [row(coordinationCards, { ...card, version: 5 })];
    const late = [row(coordinationFacts, { ...fact, requestId: uuid(51), noteId: null })];
    const dismiss = {
      action: "reviewFact", issueId, expectedVersion: 5, factId, factVersion: 1,
      decision: "return", reason: "原有依据失效，明确退回",
    } satisfies CoordinationCommand;
    const rejoined = { ...author, generation: uuid(88) };
    const changed = async (id: string) => id === author.userId ? rejoined : reviewer;
    const departed = context(reviewer, current, late, []);
    departed.ctx.memberFor = changed;
    const stale = context(reviewer, current, late, [[uuid(80)]], [[lineId, 5]]);
    for (const read of [stale, departed]) {
      const [item] = await privateFacts(read.ctx, issueId, true);
      assert.equal(item.canReview, false);
      assert.equal(item.canReturn, true);
    }
    const approve = context(reviewer, current, late);
    approve.ctx.memberFor = changed;
    await assert.rejects(privateCommand(approve.ctx, { ...dismiss, decision: "verify" }), { status: 404 });
    const reject = context(reviewer, current, late, [[generations]], [[factId, 2]]);
    reject.ctx.memberFor = changed;
    assert.deepEqual(await privateCommand(reject.ctx, dismiss), { targetId: factId, version: 2 });
    assert.deepEqual(reject.calls.filter((q) => q.sql.startsWith("update")).map((q) => q.sql.split(" ")[1]),
      ['"coordination"."facts"']);
    await assert.rejects(privateCommand(context(reviewer, current, late, [[{ writer: rejoined.generation }]]).ctx,
      dismiss), { status: 404 });
    await assert.rejects(privateCommand(context({ ...reviewer, generation: uuid(89) }, current).ctx,
      dismiss), { status: 404 });
    await assert.rejects(privateCommand(context(author, current, late).ctx, dismiss), { status: 404 });
    await assert.rejects(privateCommand(context(reviewer, [
      row(coordinationCards, { ...card, version: 5, status: "completed" }),
    ]).ctx, dismiss), { status: 409 });
  });

  it("reviews once without updating the quote, the card, or the original note", async () => {
    const command = {
      action: "reviewFact", issueId, expectedVersion: 3, factId, factVersion: 1,
      decision: "verify", reason: "核对了采购确认单",
    } satisfies CoordinationCommand;
    const locked = [row(coordinationCards, card)];
    const pending = [row(coordinationFacts, fact)];
    await assert.rejects(privateCommand(context(author, locked, pending).ctx, command), { status: 404 });
    const accepted = context(reviewer, locked, pending, [], [[factId, 2]]);
    assert.deepEqual(await privateCommand(accepted.ctx, command), { targetId: factId, version: 2 });
    assert.deepEqual(accepted.calls.filter((q) => /^update/.test(q.sql)).map((q) => q.sql.split(" ")[1]),
      ['"coordination"."facts"']);
    const reviewed = [row(coordinationFacts, { ...fact, version: 2, status: "verified", reviewedByUserId: reviewer.userId })];
    await assert.rejects(privateCommand(context(reviewer, locked, reviewed).ctx, command), { status: 412 });
    const replay = context(reviewer, locked, reviewed);
    await privateCommand(replay.ctx, command, { targetId: factId, version: 2 });
    assert.ok(!replay.calls.some((q) => q.sql.startsWith("update")));
  });
});
