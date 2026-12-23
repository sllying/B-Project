import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { drizzle } from "drizzle-orm/pg-proxy";
import type { Db } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { authorizationService } from "../services/authorization.js";
import { withCoordination } from "../services/coordination/access.js";
import { viewerRevision } from "../services/coordination/context.js";
import { proposalItems } from "../services/coordination/dashboard.js";
import { coordinationService } from "../services/coordination/index.js";
import { accessFor, checkIssue, type QuoteTx } from "../services/quote-access.js";

const actor = { companyId: "10000000-0000-4000-8000-000000000001", userId: "member", sessionId: "session" };
const generation = "30000000-0000-4000-8000-000000000003";
const revision = viewerRevision(actor, generation);
const issueId = "20000000-0000-4000-8000-000000000002";

// Exercise real Drizzle query construction and P1 access checks without
// opening a database. The proxy supplies the rows in transaction order.
function database(role = "operator", options: {
  endSession?: boolean; dbRole?: string; bindingOption?: boolean; finalExpiry?: number; probe?: boolean;
} = {}) {
  const calls: { sql: string; params: unknown[] }[] = [];
  let sessions = 0;
  const tx = drizzle(async (sql, params) => {
    calls.push({ sql, params });
    if (sql.includes("from pg_roles")) return { rows: [{ role: options.dbRole ?? "bproject_app", safe: true }] };
    if (sql.includes('from "session"')) {
      sessions++;
      return { rows: options.endSession && sessions > 1 ? [] : [[actor.sessionId]] };
    }
    if (sql.includes("set_config('bproject.session_id'")) return { rows: [] };
    if (sql.includes("jsonb_array_elements_text")) {
      return { rows: [{ allowed: !!options.bindingOption, expiry: options.finalExpiry ?? null }] };
    }
    if (options.probe && sql.includes('from "issues"')) {
      if (sql.includes("for share")) return {
        rows: [[issueId, actor.companyId, null, null, "todo", "company", null, null, null, null, null]],
      };
      if (sql.includes('"origin_kind"')) return { rows: [[issueId, actor.companyId, "manual", null, "company"]] };
      if (sql.includes('"status_version"')) return { rows: [[null, null, null, 0, null, 1, new Date(0).toISOString()]] };
      return { rows: [[issueId]] };
    }
    if (options.probe && sql.includes('from "quotes"')) {
      return { rows: sql.includes('left join "quote_grants"')
        ? [[actor.userId, ["read"], new Date(3000).toISOString()]] : [[issueId, actor.companyId, "other"]] };
    }
    if (options.bindingOption && sql.includes('from "issues"') && sql.includes('"title"') &&
        !sql.includes("coordination.has_card")) {
      return { rows: [[issueId, actor.companyId, null, null, "todo", "company", null, null, null, null, null,
        "TEST-1", "工单", new Date(5000).toISOString()]] };
    }
    if (sql.includes('from "issues"') || sql.includes('from "agents"') || sql.includes('from "goals"') ||
      sql.includes('from "coordination".') || sql.includes('"user"."name"')) return { rows: [] };
    if (sql.includes('from "company_memberships"')) {
      return { rows: sql.includes('"quote_access_generation"') ? [[generation]] : [[role]] };
    }
    if (sql.includes("extract(epoch from clock_timestamp())")) return { rows: [{ ms: "2000" }] };
    throw new Error("Unexpected data access");
  });
  const db = Object.assign(tx, { transaction: (run: (conn: unknown) => Promise<unknown>) => run(tx) }) as unknown as Db;
  return { db, calls };
}

describe("coordination session boundaries", () => {
  it("assembles an empty scoped board without fetching private notes, settings or prices", async () => {
    const { db, calls } = database();
    const board = await coordinationService(db).board(actor);
    assert.deepEqual(board, {
      companyId: actor.companyId, userId: actor.userId, viewerRevision: revision, accessExpiresAt: null,
      roles: ["employee"], canBind: false, canPropose: true, goals: [], issues: [], members: [], agents: [],
      bindingIssues: [], cards: [], proposals: [], bindings: [], todo: [], waiting: [],
    });
    const queries = calls.map(({ sql }) => sql).join("\n");
    assert.doesNotMatch(queries, /quote_terms|adapter_config|coordination"\."notes|activity_log/);
    assert.match(queries, /coordination.has_card\(.*\) is false/);
    assert.match(queries, /"quote_grants"."membership_generation"/);
  });

  it("isolates manager options from proposals and rechecks the viewer expiry before returning", async () => {
    const employee = await coordinationService(database("operator", { bindingOption: true }).db).board(actor);
    assert.deepEqual(employee.bindingIssues, []);
    for (const role of ["admin", "owner"]) {
      const { db, calls } = database(role, { bindingOption: true, finalExpiry: 4000 });
      const board = await coordinationService(db).board(actor);
      assert.deepEqual(board.bindingIssues, [{ id: issueId, identifier: "TEST-1", title: "工单" }]);
      assert.deepEqual([board.cards, board.issues, board.proposals], [[], [], []]);
      assert.equal(board.accessExpiresAt, role === "owner" ? null : new Date(4000).toISOString());
      const picker = calls.find(({ sql }) => sql.includes('from "issues"') && sql.includes('"title"') &&
        !sql.includes("coordination.has_card"))!;
      assert.ok(picker.params.includes(actor.companyId) && picker.params.includes(actor.userId));
      assert.match(picker.sql, /"hidden_at" is null/);
      assert.match(picker.sql, /"quote_grants"."membership_generation"/);
      assert.doesNotMatch(picker.sql, /quote_lines|coordination"\."cards|goal_id|"quotes"\."status"/);
      const recheck = calls.find(({ sql }) => sql.includes("jsonb_array_elements_text"))!;
      assert.match(recheck.sql, /coordination.visible_issue/);
      assert.match(recheck.sql, /min\(g.expires_at\)/);
      assert.ok(recheck.params.includes(JSON.stringify([issueId])) && recheck.params.includes(actor.userId));
    }
    await assert.rejects(coordinationService(database("admin", { bindingOption: true, finalExpiry: 2000 }).db)
      .board(actor), { status: 404 });
  });

  it("uses the application role and all three local settings and rechecks session expiry", async () => {
    const { db, calls } = database("operator", { endSession: true });
    let completed = false;
    await assert.rejects(withCoordination(db, actor, revision, true, async (ctx) => {
      assert.equal(ctx.viewerRevision, revision);
      assert.equal(ctx.generation, generation);
      completed = true;
    }), { status: 404 });
    assert.ok(completed);
    assert.deepEqual(calls[0].params, [actor.companyId, actor.userId]);
    assert.match(calls[0].sql, /bproject.company_id.*true[\s\S]*bproject.user_id.*true/);
    assert.match(calls[1].sql, /clock_timestamp\(\).*for share/);
    assert.deepEqual(calls[2].params, [actor.sessionId]);
    assert.match(calls[2].sql, /bproject.session_id.*true/);
    assert.match(calls[3].sql, /company_memberships.*for share/);
    assert.match(calls.at(-1)!.sql, /from "session".*clock_timestamp/);
  });

  it("only reminds the designated approver about a superseded proposal that can still be returned", () => {
    const proposal = {
      id: generation, issueId, approverUserId: actor.userId, proposerUserId: "other",
      status: "superseded" as const, canDecide: false, canReturn: true, expiresAt: new Date(5000).toISOString(),
    };
    const item = { targetId: proposal.id, issueId, dueAt: proposal.expiresAt, kind: "approval" };
    const empty = { todo: [], waiting: [] };
    assert.deepEqual(proposalItems(actor.userId, [proposal]), { todo: [item], waiting: [] });
    assert.deepEqual(proposalItems("other", [proposal]), empty);
    assert.deepEqual(proposalItems(actor.userId, [{ ...proposal, canReturn: false }]), empty);
    assert.deepEqual(proposalItems(actor.userId, [{ ...proposal, status: "expired" }]), empty);
    assert.deepEqual(proposalItems("other", [{ ...proposal, status: "pending" }]), { todo: [], waiting: [item] });
  });

  it("rejects stale preconditions, viewers and elevated connections before running a command", async () => {
    let entered = false;
    const run = async () => { entered = true; };
    await assert.rejects(withCoordination(database().db, actor, "old", true, run), { status: 412 });
    await assert.rejects(withCoordination(database("viewer").db, actor, revision, true, run), { status: 404 });
    const pricing = database("owner", { dbRole: "bproject_pricing" });
    await assert.rejects(withCoordination(pricing.db, actor, revision, true, run));
    assert.equal(entered, false);
  });

  it("keeps business deadlines transaction-only and rejects elapsed writes on the database clock", async () => {
    await assert.rejects(withCoordination(database().db, actor, revision, true, async (ctx) => {
      ctx.validUntil(new Date(3000), true);
      ctx.validUntil(new Date(2000));
      assert.equal(ctx.accessExpiresAt, new Date(3000).toISOString());
    }), { status: 404 });
  });

  it("merges only returned read scopes, including nested permissions", async () => {
    await withCoordination(database().db, actor, null, false, async (ctx) => {
      const dropped = ctx.fork();
      dropped.validUntil(new Date(1000), true);
      const outer = ctx.fork();
      const inner = outer.fork();
      inner.validUntil(new Date(5000), true);
      inner.validUntil(new Date(3000), false);
      inner.accept();
      assert.equal(ctx.accessExpiresAt, null);
      outer.accept();
      outer.accept();
      assert.equal(ctx.accessExpiresAt, new Date(5000).toISOString());
    });
    await assert.rejects(withCoordination(database().db, actor, null, false, async (ctx) => {
      const current = ctx.fork();
      current.validUntil(new Date(2000), true);
      current.accept();
    }), { status: 404 });
  });

  it("discards Issue rechecks for filtered cards and retains command-only checks without publishing their expiry", async () => {
    for (const accept of [false, true]) {
      const { db, calls } = database("operator", { probe: true });
      await withCoordination(db, actor, revision, true, async (ctx) => {
        const probe = ctx.fork();
        await probe.issue(issueId);
        assert.equal(probe.accessExpiresAt, new Date(3000).toISOString());
        if (accept) probe.accept(false);
        assert.equal(ctx.accessExpiresAt, null);
      });
      const checks = calls.filter(({ sql }) => sql.includes('from "issues"') && sql.includes("for share"));
      assert.equal(checks.length, accept ? 2 : 1);
    }
  });

  it("silences denied private probes in shadow mode without changing native warnings or granting access", async () => {
    const tx = drizzle(async (sql) => {
      if (sql.includes('from "company_memberships"')) return { rows: [["membership"]] };
      if (sql.includes('"origin_kind"')) return { rows: [[issueId, actor.companyId, "manual", null, "private"]] };
      return { rows: [] };
    }) as unknown as QuoteTx;
    const original = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    const warn = logger.warn;
    let warnings = 0;
    try {
      process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "shadow";
      logger.warn = () => { warnings++; };
      await assert.rejects(checkIssue(tx, {
        id: issueId, companyId: actor.companyId, projectId: null, parentId: null, status: "todo", visibility: "private",
        privacyRootIssueId: null, responsibleUserId: null, createdByUserId: null, assigneeAgentId: null, assigneeUserId: null,
      }, { userId: actor.userId, role: "admin" }, false), { status: 404 });
      assert.equal(warnings, 0);
      const native = await authorizationService(tx).decide({
        actor: { type: "board", userId: actor.userId, source: "session", ignoreInstanceAdmin: true },
        action: "issue:read", resource: { type: "issue", issueId, companyId: actor.companyId },
      });
      assert.ok(native.allowed);
      assert.equal(warnings, 1);
    } finally {
      logger.warn = warn;
      if (original === undefined) delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
      else process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = original;
    }
  });

  it("uses the same database clock for quoted issue grants as for coordination", async () => {
    let ms = "2000";
    const tx = drizzle(async (sql) => sql.includes('from "quotes"')
      ? { rows: [[actor.userId, ["read"], new Date(3000).toISOString()]] }
      : { rows: [{ ms }] }) as unknown as QuoteTx;
    const read = () => accessFor(tx, { id: issueId, companyId: actor.companyId, createdByUserId: "other" },
      { userId: actor.userId, role: "admin" });
    assert.equal((await read()).accessExpiresAt, new Date(3000).toISOString());
    ms = "3000";
    await assert.rejects(read(), { status: 404 });
    ms = "invalid";
    await assert.rejects(read(), { status: 404 });
  });

  it("never looks up a quote or a card behind an invisible native Issue", async () => {
    const { db, calls } = database("owner");
    await assert.rejects(withCoordination(db, actor, revision, true,
      (ctx) => ctx.issue(issueId, true)), { status: 404 });
    const last = calls.at(-1)!;
    assert.match(last.sql, /from "issues"[\s\S]*for update/);
    assert.ok(last.params.includes(actor.companyId) && last.params.includes("board"));
    assert.doesNotMatch(last.sql, /quote_terms|from "quotes"|from "coordination"/);
  });

  it("discards the projection if a picker grant disappeared before return", async () => {
    const { db } = database();
    await assert.rejects(withCoordination(db, actor, null, false, async (ctx) => {
      ctx.trackVisibleIssue(issueId);
      return "unavailable";
    }), { status: 404 });
  });
});
