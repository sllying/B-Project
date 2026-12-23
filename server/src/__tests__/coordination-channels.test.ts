import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { describe, it } from "vitest";
import { slackChannelReceipts, type Db } from "@paperclipai/db";
import type { SlackChannelCommand } from "@paperclipai/shared";
import { projectChannels } from "../services/coordination/channel-board.js";
import { channelService } from "../services/coordination/channels.js";
import { viewerRevision } from "../services/coordination/context.js";

const companyId = "10000000-0000-4000-8000-000000000001";
const groupId = "20000000-0000-4000-8000-000000000002";
const bindingId = "30000000-0000-4000-8000-000000000003";
const generation = "40000000-0000-4000-8000-000000000004";
const issuer = "50000000-0000-4000-8000-000000000005";
const actor = { companyId, userId: "holder", sessionId: "session" };
const revision = viewerRevision(actor, generation);
const fingerprint = "a".repeat(64);
const approved = { fingerprint, expiresAt: new Date(900_000) };
const key = "test-operation";
const issue = { action: "issueNonce", installationRevision: fingerprint, bindingId, expectedVersion: 1 } as const;
const grant = {
  action: "grantGroup", installationRevision: fingerprint, channelId: "C12345678",
  expiresAt: new Date(700_000).toISOString(), direction: "inbound_ephemeral", messageType: "slash_command", hourlyLimit: 10,
} as const;
const owner = { grantedByUserId: "authorizer", grantedByGeneration: issuer };
const group = {
  ...owner, id: groupId, version: 1, channelHint: "***5678", installationRevision: fingerprint,
  direction: grant.direction, messageType: grant.messageType, hourlyLimit: 10, expiresAt: new Date(700_000),
};
const binding = {
  ...owner, id: bindingId, version: 1, userId: actor.userId, membershipGeneration: generation,
  userHint: "***1234", boundAt: null, nonceExpiresAt: null, lastReceivedAt: null, expiresAt: new Date(600_000),
};

// Exercise the real session, schema, Drizzle queries and private receipts
// without opening a socket or provisioning any credentials or company data.
function fixture(options: {
  role?: "operator" | "owner" | "viewer" | "admin"; status?: string; grantor?: string;
  holder?: string; claimed?: boolean; endsAt?: number; capacity?: number; sessionEnded?: boolean; now?: number;
} = {}) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const receipts = new Map<unknown, unknown[]>();
  let nonceExpiry: string | null = null;
  let version = 1;
  let groupGranted = false;
  let memberGranted = false;
  let groupRevoked = false;
  let revoked = false;
  let sessions = 0;
  const role = options.role ?? "operator";
  const holder = options.holder ?? generation;
  const expires = new Date(options.endsAt ?? 600_000).toISOString();
  const tx = drizzle(async (sql, params) => {
    calls.push({ sql, params });
    if (sql.includes("from pg_roles")) return { rows: [{ role: "bproject_app", safe: true }] };
    if (sql.includes('from "session"')) return { rows: ++sessions > 1 && options.sessionEnded ? [] : [[actor.sessionId]] };
    if (sql.includes("set_config(") || sql.includes("pg_advisory_xact_lock")) return { rows: [] };
    if (sql.includes("extract(epoch from clock_timestamp())")) return { rows: [{ ms: String(options.now ?? 1000) }] };
    if (sql.includes('from "companies"')) return { rows: [[options.status ?? "active"]] };
    if (sql.includes('from "company_memberships"')) {
      if (sql.includes('"user"."id",')) return { rows: [[actor.userId, role, generation], ["authorizer", "owner", issuer]] };
      const isIssuer = params.includes("authorizer");
      return { rows: [[sql.includes("quote_access_generation")
        ? (isIssuer ? issuer : generation) : (isIssuer ? options.grantor ?? "owner" : role)]] };
    }
    if (sql.includes('from "channels"."slack_receipts"')) {
      const previous = receipts.get(params[2]);
      return { rows: previous ? [previous] : [] };
    }
    if (sql.startsWith('insert into "channels"."slack_receipts"')) {
      const row = {
        companyId, id: params[1], ...Object.fromEntries(
          ["actorUserId", "membershipGeneration", "idempotencyKey", "requestHash", "action", "targetId", "version"]
            .map((name, i) => [name, params[i + 2]]),
        ),
      };
      receipts.set(params[4], Object.keys(getTableColumns(slackChannelReceipts)).map((k) => row[k as keyof typeof row] ?? null));
      return { rows: [[row.id]] };
    }
    if (sql.includes("count(*)")) return { rows: [[options.capacity ?? 0]] };
    if (sql.startsWith('insert into "channels"."slack_groups"')) {
      groupGranted = true;
      return { rows: [[groupId, 1]] };
    }
    if (sql.startsWith('insert into "channels"."slack_bindings"')) {
      memberGranted = true;
      return { rows: [[bindingId, 1]] };
    }
    if (sql.includes('left join "channels"."slack_bindings"')) {
      if (groupRevoked || revoked || (!groupGranted && !memberGranted && !nonceExpiry)) return { rows: [] };
      const parent = [groupId, 1, group.channelHint, fingerprint, group.expiresAt.toISOString(), 10,
        grant.direction, grant.messageType, ...(groupGranted ? [actor.userId, generation] : ["authorizer", issuer])];
      if (!nonceExpiry && !memberGranted) return { rows: [[...parent, ...Array(11).fill(null)]] };
      return { rows: [[...parent,
        bindingId, version, actor.userId, binding.userHint, holder, expires,
        ...(memberGranted ? [actor.userId, generation] : ["authorizer", issuer]), null, nonceExpiry, null]] };
    }
    if (sql.includes('from "channels"."slack_groups"')) {
      return { rows: [[groupId, groupRevoked ? 2 : 1, fingerprint, group.expiresAt.toISOString(), groupRevoked ? expires : null,
        ...(groupGranted ? [actor.userId, generation] : ["authorizer", issuer])]] };
    }
    if (sql.startsWith('select "group_id"')) return { rows: [[groupId]] };
    if (sql.includes('from "channels"."slack_bindings"')) {
      return { rows: [[bindingId, version, actor.userId, holder, expires, revoked ? expires : null,
        ...(memberGranted ? [actor.userId, generation] : ["authorizer", issuer]), options.claimed ? new Date(0).toISOString() : null]] };
    }
    if (sql.startsWith('update "channels"."slack_groups"')) {
      groupRevoked = true;
      return { rows: [[groupId, 2]] };
    }
    if (sql.startsWith('update "channels"."slack_bindings"')) {
      version = Number(params[0]);
      if (sql.includes('"nonce_hash" =')) nonceExpiry = String(params[2]);
      else revoked = true;
      return { rows: [[bindingId, version]] };
    }
    throw new Error("Unexpected data access");
  });
  const db = Object.assign(tx, { transaction: (run: (conn: unknown) => Promise<unknown>) => run(tx) }) as unknown as Db;
  const service = channelService(db, async () => approved);
  const command = (input: SlackChannelCommand = issue, token = key) => service.command(actor, revision, input, token);
  const receipt = (input: SlackChannelCommand = issue, token = key) => service.receipt(actor, revision, input, token);
  return { db, calls, command, receipt, service };
}

describe("Slack channel management", () => {
  it("only looks up committed commands, with a fresh board and no writes or code on any action", async () => {
    const actions: SlackChannelCommand[] = [
      grant,
      { action: "grantMember", groupId, userId: actor.userId, slackUserId: "U12345678",
        expectedVersion: 1, installationRevision: fingerprint, expiresAt: binding.expiresAt.toISOString() },
      issue, { action: "revokeMember", bindingId, expectedVersion: 1 }, { action: "revokeGroup", groupId, expectedVersion: 1 },
    ];
    for (const action of actions) {
      const { calls, command, receipt } = fixture({ role: "owner" });
      await assert.rejects(receipt(action), { status: 404 });
      assert.doesNotMatch(calls.map(q => q.sql).join("\n"), /insert|update|delete|pg_advisory|slack_groups|slack_bindings/);
      const first = await command(action);
      const offset = calls.length;
      const result = await receipt(action);
      assert.deepEqual(result, { board: first.board, nonce: null, receipt: { id: first.receipt.id, replayed: true } });
      const reads = calls.slice(offset);
      const lookup = reads.find(q => q.sql.includes('from "channels"."slack_receipts"'));
      assert.deepEqual(lookup?.params.slice(0, 2), [companyId, actor.userId]);
      assert.deepEqual(lookup?.params.slice(3), [generation, first.receipt.id]);
      assert.ok(reads.some(q => q.sql.includes('left join "channels"."slack_bindings"')));
      assert.doesNotMatch(reads.map(q => q.sql).join("\n"), /insert|update|delete|pg_advisory|nonce_hash|slack_inbox|chat_deliveries/);
    }
  });

  it("binds a lookup to the issuing session and checks the current holder, issuer and installation", async () => {
    const options: { grantor?: string; sessionEnded?: boolean } = {};
    const { db, calls, service, command, receipt } = fixture(options);
    const first = await command();
    const offset = calls.length;
    await assert.rejects(receipt(issue, "other"), { status: 404 });
    await assert.rejects(receipt({ ...issue, expectedVersion: 2 }), { status: 409 });
    await assert.rejects(service.receipt(actor, revision, issue), { status: 422 });
    await assert.rejects(service.receipt(actor, revision, { ...issue, extra: true }, key), { status: 422 });
    await assert.rejects(service.receipt(actor, viewerRevision(actor, issuer), issue, key), { status: 412 });
    const next = { ...actor, sessionId: "new-session" };
    await assert.rejects(service.receipt(next, revision, issue, key), { status: 412 });
    await assert.rejects(service.receipt(next, viewerRevision(next, generation), issue, key), { status: 404 });
    for (const other of [{ ...actor, companyId: groupId }, { ...actor, userId: "other" }]) {
      await assert.rejects(service.receipt(other, viewerRevision(other, generation), issue, key), { status: 404 });
    }
    const changed = channelService(db, async () => ({ ...approved, fingerprint: "b".repeat(64) }));
    await assert.rejects(changed.receipt(actor, revision, issue, key), { status: 412 });
    await assert.rejects(channelService(db, async () => null).receipt(actor, revision, issue, key), { status: 404 });
    options.grantor = "admin";
    await assert.rejects(receipt(), { status: 404 });
    options.grantor = "owner";
    const found = await receipt();
    assert.deepEqual(found.receipt, { id: first.receipt.id, replayed: true });
    assert.equal(found.nonce, null);
    assert.equal(found.board.installationExpiresAt, null);
    options.sessionEnded = true;
    await assert.rejects(receipt(), { status: 404 });
    assert.doesNotMatch(calls.slice(offset).map(q => q.sql).join("\n"), /insert|update|delete|pg_advisory/);
  });

  it("keeps a key spent across logins and refuses receipt release after revocation or expiry", async () => {
    const options = { now: 1000 };
    const { command, receipt, calls, service } = fixture();
    await command();
    const next = { ...actor, sessionId: "next" };
    await assert.rejects(service.command(next, viewerRevision(next, generation), issue, key), { status: 404 });
    assert.equal(calls.filter(q => q.sql.startsWith("update")).length, 1);
    const expiring = fixture(options);
    await expiring.command();
    options.now = binding.expiresAt.getTime();
    await assert.rejects(expiring.receipt(), { status: 404 });
    const revoke = { action: "revokeMember", bindingId, expectedVersion: 2 } as const;
    await command(revoke, "revoke");
    const offset = calls.length;
    await assert.rejects(receipt(), { status: 404 });
    assert.equal((await receipt(revoke, "revoke")).receipt.replayed, true);
    assert.doesNotMatch(calls.slice(offset).map(q => q.sql).join("\n"), /insert|update|delete|pg_advisory/);
  });

  it("hides direct and wrapped database permission denials at the channel transaction boundary", async () => {
    const { db, command } = fixture();
    await command();
    const denied = Object.assign(new Error("private driver detail"), { code: "42501" });
    const service = channelService(db, async () => { throw new Error("query failed", { cause: denied }); });
    await assert.rejects(service.board(actor, revision), { status: 404, message: "协作事项不存在或无权访问" });
    await assert.rejects(service.receipt(actor, revision, issue, key), { status: 404 });
    await assert.rejects(service.command(actor, revision, issue, "fresh"), { status: 404 });
    const rejecting = { transaction: async () => { throw denied; } } as unknown as Db;
    await assert.rejects(channelService(rejecting, async () => null).board(actor, revision), { status: 404 });
    const otherFailure = channelService(db, async () => { throw new Error("unexpected"); });
    await assert.rejects(otherFailure.board(actor, revision), /unexpected/);
  });

  it("fails closed without an installation and excludes unrelated company activity", async () => {
    const { db, calls } = fixture({ role: "owner" });
    const service = channelService(db, async () => null);
    const board = await service.board(actor, revision);
    assert.deepEqual(board, {
      companyId, userId: actor.userId, viewerRevision: revision, canManage: true, enabled: false,
      installationRevision: null, installationExpiresAt: null, accessExpiresAt: null, groups: [], bindings: [],
    });
    await assert.rejects(service.command(actor, revision, grant, key), { status: 409 });
    await assert.rejects(service.command(actor, revision, { ...grant, secretId: groupId }, key), { status: 422 });
    await assert.rejects(service.command(actor, revision, grant), { status: 422 });
    await assert.rejects(service.board(actor, "stale"), { status: 412 });
    assert.doesNotMatch(calls.map((q) => q.sql).join("\n"), /insert|update |delete |"agents"|activity_log|issues|notes|chat_deliveries/);
  });

  it("checks current owner, installation, capacity and grant deadlines before materializing hashes", async () => {
    await assert.rejects(fixture({ role: "admin" }).command(grant), { status: 404 });
    await assert.rejects(fixture({ role: "owner", status: "paused" }).command(grant), { status: 409 });
    await assert.rejects(fixture({ role: "owner", capacity: 100 }).command(grant), { status: 409 });
    const { command, calls } = fixture({ role: "owner" });
    await assert.rejects(command({ ...grant, expiresAt: new Date(900_001).toISOString() }), { status: 422 });
    await assert.rejects(command({ ...grant, installationRevision: "b".repeat(64) }), { status: 412 });
    const result = await command(grant);
    assert.equal(result.board.installationExpiresAt, approved.expiresAt.toISOString());
    assert.equal(result.board.accessExpiresAt, grant.expiresAt);
    assert.equal(result.board.groups[0].status, "active");
    assert.equal(result.board.groups[0].channelHint, "***5678");
    assert.deepEqual(result.board.bindings, []);
    assert.ok(calls.some((q) => q.params.includes(createHash("sha256").update(grant.channelId).digest("hex"))));
    assert.doesNotMatch(JSON.stringify(calls), /C12345678|test-operation/);
  });

  it("binds grants to a live member and the approved group version without persisting an external id", async () => {
    const member = {
      action: "grantMember", groupId, userId: actor.userId, slackUserId: "U12345678",
      expectedVersion: 1, installationRevision: fingerprint, expiresAt: binding.expiresAt.toISOString(),
    } as const;
    await assert.rejects(fixture({ role: "admin" }).command(member), { status: 404 });
    const { command, calls } = fixture({ role: "owner" });
    await assert.rejects(command({ ...member, expectedVersion: 2 }), { status: 412 });
    await assert.rejects(command({ ...member, expiresAt: new Date(700_001).toISOString() }), { status: 422 });
    await command(member);
    const insert = calls.find((q) => q.sql.startsWith('insert into "channels"."slack_bindings"'));
    assert.ok(insert && insert.params.includes(generation) && insert.params.includes(groupId));
    assert.ok(insert.params.includes(createHash("sha256").update(member.slackUserId).digest("hex")));
    assert.doesNotMatch(JSON.stringify(calls), /U12345678/);
  });

  it("locks the parent first, stores only a digest and never returns a code on replay", async () => {
    const { command, calls } = fixture();
    const first = await command();
    assert.ok(first.nonce && /^[a-zA-Z0-9_-]{43}$/.test(first.nonce.value));
    assert.equal(first.nonce.expiresAt, new Date(301_000).toISOString());
    assert.equal(first.board.bindings[0].nonceExpiresAt, first.nonce.expiresAt);
    assert.equal(first.board.bindings[0].version, 2);
    const hash = createHash("sha256").update(first.nonce.value).digest("hex");
    const again = await command();
    assert.deepEqual(again.receipt, { id: first.receipt.id, replayed: true });
    assert.equal(again.nonce, null);
    await assert.rejects(command({ ...issue, expectedVersion: 2 }), { status: 409 });
    const writes = calls.filter((q) => q.sql.startsWith("update"));
    assert.equal(writes.length, 1);
    assert.ok(writes[0].params.includes(hash));
    assert.ok(!JSON.stringify(calls).includes(first.nonce.value));
    assert.ok(!JSON.stringify(again).includes(hash));
    const parent = calls.findIndex((q) => q.sql.includes('"slack_groups"') && q.sql.endsWith("for share"));
    const child = calls.findIndex((q) => q.sql.includes('"slack_bindings"') && q.sql.endsWith("for update"));
    assert.ok(parent >= 0 && child > parent);
  });

  it("rotates the code on a new explicit request, without reviving the old code on a retry", async () => {
    const { command, receipt, calls } = fixture();
    const first = await command();
    await assert.rejects(command(issue, "renew"), { status: 412 });
    const second = await command({ ...issue, expectedVersion: 2 }, "renew");
    assert.ok(first.nonce && second.nonce && first.nonce.value !== second.nonce.value);
    assert.equal(second.board.bindings[0].version, 3);
    const replay = await command();
    assert.deepEqual(await receipt(), replay);
    assert.equal(replay.nonce, null);
    assert.equal(replay.board.bindings[0].version, 3);
    assert.equal(calls.filter((q) => q.sql.startsWith("update")).length, 2);
  });

  it("restricts codes to current pending holders with both issuer and session authority", async () => {
    for (const options of [{ role: "viewer" }, { grantor: "admin" }, { holder: issuer }, { endsAt: 999 },
      { role: "owner", holder: issuer }, { sessionEnded: true }] as const) {
      await assert.rejects(fixture(options).command(), { status: 404 });
    }
    await assert.rejects(fixture({ claimed: true }).command(), { status: 409 });
    await assert.rejects(fixture().command({ ...issue, expectedVersion: 2 }), { status: 412 });
    const result = await fixture({ endsAt: 5000 }).command();
    assert.equal(result.nonce?.expiresAt, new Date(5000).toISOString());
  });

  it("fails closed if the installation changes while a code request is in flight", async () => {
    const { db } = fixture();
    let reads = 0;
    const service = channelService(db, async () =>
      ++reads === 1 ? approved : { ...approved, fingerprint: "b".repeat(64) });
    await assert.rejects(service.command(actor, revision, issue, key), { status: 412 });
    assert.equal(reads, 2);
  });

  it("permits revocation even after the company, installation, issuer or holder lost authority", async () => {
    const revoke = { action: "revokeMember", bindingId, expectedVersion: 1 } as const;
    await assert.rejects(fixture({ holder: issuer }).command(revoke), { status: 404 });
    const paused = fixture({ role: "owner", status: "archived", holder: issuer, endsAt: 500 });
    assert.equal((await paused.command(revoke)).board.enabled, false);
    await paused.command({ action: "revokeGroup", groupId, expectedVersion: 1 }, "group");
    assert.ok(paused.calls.some((q) => q.sql.startsWith('update "channels"."slack_groups"')));
    const { db, calls } = fixture({ grantor: "admin" });
    const service = channelService(db, async () => { throw new Error("unavailable"); });
    const result = await service.command(actor, revision, revoke, key);
    assert.equal(result.board.enabled, false);
    assert.equal(result.nonce, null);
    assert.ok(calls.some((q) => q.sql.startsWith("update") && q.sql.includes('"revoked_at" =')));
  });

  it("keeps interaction times private and shows invalid grants only to their owner or current holder", () => {
    const ctx = { ...actor, generation, viewerRevision: revision, role: "owner" } as const;
    const current = new Map([["authorizer", { owner: true, generation: issuer }], [actor.userId, { owner: false, generation }]]);
    const now = new Date(1000);
    const rows = [{ group, binding: { ...binding, boundAt: now, lastReceivedAt: now } }];
    const project = (viewer: Parameters<typeof projectChannels>[0]) =>
      projectChannels(viewer, approved, rows, current, now);
    assert.equal(project(ctx).bindings[0].receipt, "accepted");
    const unrelated = project({ ...ctx, role: "operator", userId: "other" });
    assert.equal(unrelated.installationExpiresAt, null);
    assert.equal(unrelated.accessExpiresAt, null);
    assert.equal(projectChannels(ctx, approved, [], current, approved.expiresAt).installationExpiresAt, null);
    assert.equal(project({ ...ctx, userId: "other" }).bindings[0].lastReceivedAt, null);
    assert.deepEqual(project({ ...ctx, role: "operator", userId: "other" }).groups, []);
    assert.deepEqual(project({ ...ctx, role: "operator", generation: issuer }).bindings, []);
    current.delete("authorizer");
    assert.equal(project(ctx).groups[0].status, "invalid");
    assert.equal(project(ctx).bindings[0].status, "invalid");
  });
});
