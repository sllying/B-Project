import { randomUUID } from "node:crypto";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { assistantHandoffReceipts, coordinationCards, type Db } from "@paperclipai/db";
import type { AssistantArtifact, AssistantHandoffCommand } from "@paperclipai/shared";
import { HttpError } from "../../errors.js";
import { withCoordination } from "../coordination/access.js";
import { viewerRevision } from "../coordination/context.js";
import { planDigest } from "../coordination/plan-rules.js";
import { lockIssue } from "../quote-access.js";
import { handoffSession, metadata, type Handoff } from "./access.js";
import { applyCommand, packageExpiry } from "./commands.js";
import { assistantHandoffService, handoffError } from "./index.js";
import { buildAssistantPackage } from "./package.js";
import { requestIdentity } from "./receipts.js";

vi.mock("../quote-access.js", () => ({
  activeMember: async (tx: { role: string }) => ({ role: tx.role }),
  databaseTime: async (tx: { state: { clock: Date } }) => tx.state.clock,
  lockIssue: vi.fn(async (_tx, companyId, _member, id) => ({ id, companyId, status: "in_progress" })),
  checkIssue: vi.fn(),
}));
vi.mock("../execution/authorize.js", () => ({ assertTaskCurrent: vi.fn() }));

const actor = { companyId: randomUUID(), userId: randomUUID(), sessionId: randomUUID() };
const generation = randomUUID();
const revision = viewerRevision(actor, generation);
const issueId = randomUUID();
const now = new Date("2030-01-01T10:00:00.000Z");
const at = (delta: number) => new Date(now.getTime() + delta);
const selection = { template: "csv_import" as const, checks: ["headers", "rows"] };
const pack = buildAssistantPackage({ ...selection, delegationId: randomUUID(), expiresAt: at(60_000).toISOString() });
const pending: Handoff = {
  id: randomUUID(), issueId, version: 1, status: "pending", cardVersion: 4, selection,
  delegationId: pack.delegationId, packageDigest: pack.packageDigest, artifactDigest: null,
  createdAt: at(-5000), expiresAt: at(60_000),
};
const candidate: AssistantArtifact = {
  version: 1, delegationId: pack.delegationId, packageDigest: pack.packageDigest, fileName: "candidate.txt",
  content: "空行应标注原行号", toolName: "文本助手", toolVersion: "1.0", evidence: ["未运行测试"],
};
const artifactDigest = planDigest(candidate);
const imported: Handoff = { ...pending, status: "imported", version: 2, artifactDigest };
const issue = { action: "issue", issueId, expectedVersion: 4, selection, ttlMinutes: 5 } as const;
const upload = { action: "import", issueId, expectedVersion: 4, handoffId: pending.id, handoffVersion: 1,
  raw: JSON.stringify(candidate) } as const;
const confirm = { action: "confirm", issueId, expectedVersion: 4, handoffId: pending.id, handoffVersion: 2,
  artifactDigest } as const;
const revoke = { action: "revoke", handoffId: pending.id, handoffVersion: 1 } as const;
const key = randomUUID();
const receiptId = randomUUID();

function fields(columns: object, row: Record<string, unknown>) {
  return Object.keys(columns).map((field) => row[field] ?? null);
}

// Exercise Drizzle's actual SQL, the P2 transaction/expiry checks, P3 executor
// roles and P4.2 card gates without a PG server, model, credentials or files.
// The proxy does not emulate database RLS, triggers or lock contention.
function capture(options: {
  rows?: Handoff[]; afterLock?: Handoff; prior?: AssistantHandoffCommand; active?: boolean;
  afterCommit?: AssistantHandoffCommand;
  role?: string; enabled?: boolean; company?: string; deadline?: Date; card?: Record<string, unknown>;
  artifact?: AssistantArtifact; grant?: Date; other?: boolean; expireOnRead?: boolean;
} = {}) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const own = options.rows ?? [pending];
  const proxy = drizzle(async (sql, params) => {
    calls.push({ sql, params });
    if (sql.includes("from pg_roles")) return { rows: [{ role: "bproject_app", safe: true }] };
    if (sql.includes('from "session"')) {
      return { rows: [[sql.startsWith('select "id"') ? actor.sessionId : options.deadline ?? at(120_000)]] };
    }
    if (sql.includes('from "company_memberships"')) return { rows: [[generation]] };
    if (sql.includes('from "companies"')) return { rows: [[options.company ?? "active"]] };
    if (sql.includes('from "issues"')) return { rows: [[null, null, null, 0, null, 1, now]] };
    if (sql.includes('join "quote_grants"') && options.grant) return { rows: [[options.grant]] };
    if (sql.includes('from "coordination"."cards"')) {
      return { rows: [fields(getTableColumns(coordinationCards), {
        companyId: actor.companyId, issueId: params[1], version: 4, status: "active", claimedAt: at(-30_000),
        executorUserId: actor.userId, generations: { [actor.userId]: generation },
        spec: { executorUserId: actor.userId, reviewerUserId: "reviewer", audienceUserIds: [],
          finalDeadlineAt: at(180_000).toISOString() },
        ...options.card,
      })] };
    }
    if (sql.includes('from "assistant_handoffs"."receipts"')) {
      const command = calls.some((call) => call.sql.startsWith('insert into "assistant_handoffs"."receipts"'))
        ? options.afterCommit : options.prior;
      return { rows: command ? [fields(getTableColumns(assistantHandoffReceipts), {
        ...requestIdentity(actor, { command, key }), id: receiptId, action: command.action,
        membershipGeneration: generation, targetId: pending.id, version: command.action === "issue" ? 1 : command.handoffVersion + 1,
      })] : [] };
    }
    if (sql.includes("assistant_handoffs.other_handoffs")) {
      return { rows: options.other ? [{ id: randomUUID(), status: "imported", version: 2, mine: false,
        expires: String(pending.expiresAt.getTime()) }] : [] };
    }
    if (sql.includes("assistant_handoffs.read_artifact")) {
      if (options.expireOnRead) state.clock = pending.expiresAt;
      return { rows: [[imported.id, imported.version, options.artifact ?? candidate]] };
    }
    if (sql.includes('from "assistant_handoffs"."handoffs"')) {
      const locked = sql.includes("active_handoff");
      const rows = locked && options.afterLock ? [options.afterLock] : own;
      return { rows: rows.map((row) => [...fields(metadata, row), ...(locked ? [options.active ?? true] : [])]) };
    }
    if (sql.includes("assistant_handoffs.revoke")) return { rows: [{ version: 2 }] };
    if (sql.startsWith('insert into "assistant_handoffs"."receipts"')) return { rows: [[receiptId]] };
    if (sql.startsWith('insert into "assistant_handoffs"."handoffs"')) return { rows: [[pending.id, 1]] };
    if (sql.startsWith('update "assistant_handoffs"."handoffs"')) return { rows: [[pending.id, own[0].version + 1]] };
    return { rows: [] };
  });
  const state = { clock: now, role: options.role ?? "operator" };
  const db = Object.assign(proxy, { role: state.role, state,
    transaction: (run: (tx: unknown) => Promise<unknown>) => run(proxy),
  }) as unknown as Db;
  const service = assistantHandoffService(db, options.enabled ?? true);
  const apply = (command: AssistantHandoffCommand) => withCoordination(db, actor, revision, true, async (ctx) =>
    applyCommand(ctx, await handoffSession(ctx, actor.sessionId, true), command));
  return { calls, service, apply };
}

beforeEach(() => vi.clearAllMocks());

describe("private assistant handoffs", () => {
  it("uses the shortest live deadline and binds a fresh anonymous delegation to the original session", async () => {
    expect(packageExpiry(now, 60, at(7_200_000))).toEqual(at(3_600_000));
    expect(packageExpiry(now, 1, at(120_000))).toEqual(at(60_000));
    expect(() => packageExpiry(now, 5, now)).toThrow();
    const { apply, calls } = capture({ deadline: at(22_000) });
    await expect(apply(issue)).resolves.toEqual({ targetId: pending.id, version: 1 });
    const insert = calls.find(({ sql }) => sql.startsWith("insert"))!;
    expect(insert.params).toEqual(expect.arrayContaining([
      actor.companyId, actor.userId, actor.sessionId, generation, revision, issueId, 4, at(22_000).toISOString(),
    ]));
    expect(insert.params).not.toContain(pending.delegationId);
    expect(insert.params).not.toContain(pack.task);
  });

  it("never admits a missing receipt or changes the original key's effect", async () => {
    const { calls, service } = capture();
    await expect(service.receipt(actor, revision, issue, key)).rejects.toMatchObject({ status: 404 });
    const query = calls.find(({ sql }) => sql.includes('from "assistant_handoffs"."receipts"'))!;
    expect(query.params).toEqual([actor.companyId, actor.userId, actor.sessionId, generation,
      requestIdentity(actor, { command: issue, key }).idempotencyKey]);
    expect(calls.some(({ sql }) => /advisory|insert|update|delete/i.test(sql))).toBe(false);
    const replay = capture({ prior: issue, role: "owner" });
    const result = await replay.service.command(actor, revision, issue, key);
    expect(result.receipt).toEqual({ id: receiptId, replayed: true });
    expect(result.package).toEqual(pack);
    expect(result.board.accessExpiresAt).toBe(pack.expiresAt);
    await expect(replay.service.command(actor, revision, { ...issue, ttlMinutes: 1 }, key))
      .rejects.toMatchObject({ status: 409 });
    expect(replay.calls.some(({ sql }) => sql.includes("pg_advisory_xact_lock"))).toBe(true);
    expect(replay.calls.some(({ sql }) => /^(insert|update|delete)/i.test(sql))).toBe(false);
    expect(JSON.stringify(replay.calls)).not.toContain(key);
  });

  it("rejects a stale session or member revision before looking up any handoff", async () => {
    const { service, calls } = capture({ prior: issue });
    for (const stale of [viewerRevision({ ...actor, sessionId: randomUUID() }, generation), viewerRevision(actor, randomUUID())]) {
      await expect(service.receipt(actor, stale, issue, key)).rejects.toMatchObject({ status: 412 });
    }
    expect(calls.some(({ sql }) => sql.includes("assistant_handoffs"))).toBe(false);
  });

  it("never returns a package after import, expiry, rejection or concurrent withdrawal", async () => {
    for (const row of [imported, { ...pending, expiresAt: now }, { ...imported, status: "rejected" as const, version: 3 },
      { ...pending, status: "revoked" as const, version: 2 }]) {
      const { service } = capture({ prior: issue, afterLock: row });
      const result = await service.receipt(actor, revision, issue, key);
      expect(result.package).toBeNull();
      const item = result.board.handoffs[0];
      if (row === imported) expect(item.artifact).toEqual(candidate);
      else expect(item).toMatchObject({ artifact: null, issueId: null, delegationId: null, packageDigest: null });
    }
  });

  it("keeps revoked authority and invalid cards out of reads and writes even for an owner", async () => {
    for (const options of [{ enabled: false }, { company: "archived" }, { role: "viewer" }, { active: false },
      { role: "owner", card: { executorUserId: "other" } }, { card: { generations: { [actor.userId]: randomUUID() } } },
      { card: { version: 5 } }, { card: { claimedAt: null } }, { card: { wait: {} } }, { card: { status: "paused" } },
      { grant: now }, { deadline: at(500) }]) {
      const { service, calls } = capture({ ...options, rows: [imported] });
      const board = await service.board(actor, revision);
      expect(board.handoffs[0]).toMatchObject({
        status: "invalid", issueId: null, artifact: null, artifactDigest: null, selection: null, packageDigest: null,
      });
      await expect(service.command(actor, revision, confirm, key)).rejects.toBeInstanceOf(HttpError);
      expect(calls.some(({ sql }) => /read_artifact|^(insert|update|delete)/i.test(sql))).toBe(false);
    }
  });

  it("orders the distinct Issue checks and rechecks them before release", async () => {
    const another = { ...pending, id: randomUUID(), issueId: randomUUID(), delegationId: randomUUID() };
    another.packageDigest = buildAssistantPackage({ ...selection, delegationId: another.delegationId,
      expiresAt: pack.expiresAt }).packageDigest;
    const ids = [another.issueId, issueId].sort();
    const { service } = capture({ rows: [another, pending].sort((a, b) => b.issueId.localeCompare(a.issueId)) });
    expect((await service.board(actor, revision)).handoffs).toHaveLength(2);
    expect(vi.mocked(lockIssue).mock.calls.map((call) => call[3])).toEqual([...ids, ...ids]);
  });

  it("uses the guarded withdrawal while disabled, including for a demoted member", async () => {
    for (const role of ["viewer", "owner"]) {
      const { service, calls } = capture({ rows: [], role, enabled: false, other: role === "owner" });
      const board = await service.board(actor, revision);
      if (role === "owner") expect(board.handoffs[0]).toMatchObject({
        mine: false, status: "imported", artifact: null, artifactDigest: null, issueId: null, selection: null,
      });
      // Simulate a lost refresh after the private withdrawal and receipt.
      await expect(service.command(actor, revision, revoke, key)).rejects.toMatchObject({ status: 503 });
      expect(calls.find(({ sql }) => sql.includes("assistant_handoffs.revoke"))?.params)
        .toEqual([actor.companyId, pending.id, 1]);
      const audit = calls.filter(({ sql }) => /^(insert|update|delete)/i.test(sql));
      expect(audit).toHaveLength(1);
      expect(audit[0].params).toEqual(expect.arrayContaining([actor.userId, actor.sessionId, generation, "revoke", 2]));
      expect(lockIssue).not.toHaveBeenCalled();
    }
  });

  it("can verify the private revocation receipt without material or access to the old card", async () => {
    const withdrawn: Handoff = { ...pending, status: "revoked", version: 2 };
    const { service, calls } = capture({ role: "viewer", enabled: false, rows: [withdrawn], afterCommit: revoke });
    const result = await service.command(actor, revision, revoke, key);
    expect(result.receipt).toEqual({ id: receiptId, replayed: false });
    expect(result.package).toBeNull();
    expect(result.board.handoffs[0]).toMatchObject({ status: "revoked", issueId: null, artifact: null });
    const replay = await service.receipt(actor, revision, revoke, key);
    expect(replay.receipt).toEqual({ id: receiptId, replayed: true });
    expect(calls.filter(({ sql }) => sql.includes("assistant_handoffs.revoke"))).toHaveLength(1);
    expect(lockIssue).not.toHaveBeenCalled();
  });

  it("binds the raw return to this exact package and never reads the candidate on a stale decision", async () => {
    const { apply, calls } = capture();
    const raw = JSON.stringify({ ...candidate, delegationId: randomUUID() });
    await expect(apply({ ...upload, raw })).rejects.toMatchObject({ status: 422 });
    await expect(apply({ ...upload, handoffId: randomUUID() })).rejects.toMatchObject({ status: 404 });
    await expect(apply({ ...upload, expectedVersion: 3 })).rejects.toMatchObject({ status: 412 });
    await expect(apply(confirm)).rejects.toMatchObject({ status: 412 });
    expect(calls.some(({ sql }) => /read_artifact|^(insert|update|delete)/i.test(sql))).toBe(false);
    const changed = { ...upload, raw: upload.raw + " " };
    const replay = capture({ prior: upload, rows: [imported] });
    await expect(replay.service.receipt(actor, revision, changed, key)).rejects.toMatchObject({ status: 409 });
    const result = await replay.service.receipt(actor, revision, upload, key);
    expect(result.package).toBeNull();
    expect(result.board.handoffs[0]).toMatchObject({ artifact: candidate, artifactDigest });
    expect(JSON.stringify(replay.calls)).not.toContain(candidate.content);
  });

  it("allows a single verified import and binds review to the stored digest and version without P2 writes", async () => {
    const initial = capture();
    await expect(initial.apply(upload)).resolves.toEqual({ targetId: pending.id, version: 2 });
    const uploadSql = initial.calls.find(({ sql }) => sql.startsWith("update"))!;
    expect(uploadSql.params).toContain(artifactDigest);
    expect(uploadSql.params).toContain("imported");
    const { apply, calls } = capture({ rows: [imported] });
    await expect(apply(upload)).rejects.toMatchObject({ status: 412 });
    await expect(apply({ ...upload, handoffVersion: 2 })).rejects.toMatchObject({ status: 409 });
    await expect(apply({ ...confirm, artifactDigest: "b".repeat(64) })).rejects.toMatchObject({ status: 409 });
    expect(calls.some(({ sql }) => sql.startsWith("update"))).toBe(false);
    await expect(apply(confirm)).resolves.toEqual({ targetId: pending.id, version: 3 });
    const writes = calls.filter(({ sql }) => /^(insert|update|delete)/i.test(sql));
    expect(writes).toHaveLength(1);
    expect(writes[0].sql).toMatch(/^update "assistant_handoffs"."handoffs"/);
    expect(writes[0].params).toContain("confirmed");
    expect(JSON.stringify(writes)).not.toContain(candidate.content);
    const rejected = capture({ rows: [imported] });
    await rejected.apply({ ...confirm, action: "reject" });
    expect(rejected.calls.find(({ sql }) => sql.startsWith("update"))?.params)
      .toEqual(expect.arrayContaining(["rejected", null]));
  });

  it("drops changed evidence, a stale package and a candidate expiring during review", async () => {
    const changed = capture({ rows: [imported], artifact: { ...candidate, evidence: ["内容变动"] } });
    expect((await changed.service.board(actor, revision)).handoffs[0].artifact).toBeNull();
    await expect(changed.apply(confirm)).rejects.toMatchObject({ status: 409 });
    const stale = capture({ rows: [{ ...pending, packageDigest: "c".repeat(64) }], prior: issue });
    await expect(stale.service.receipt(actor, revision, issue, key)).rejects.toMatchObject({ status: 404 });
    const expired = capture({ rows: [imported], expireOnRead: true });
    await expect(expired.apply(confirm)).rejects.toMatchObject({ status: 404 });
  });

  it("rejects malformed or repeated fields and removes input and driver details at the boundary", async () => {
    const { service, calls } = capture();
    for (const raw of [upload.raw.replace("{", '{"version":1,'), JSON.stringify({ ...candidate, published: true })]) {
      await expect(service.command(actor, revision, { ...upload, raw }, key)).rejects.toMatchObject({ status: 422 });
    }
    expect(calls).toHaveLength(0);
    const duplicate = new Error(candidate.content, { cause: { code: "23505", constraint_name: "assistant_pending_once" } });
    expect(handoffError(duplicate, false).status).toBe(409);
    expect(handoffError(duplicate, true).status).toBe(503);
    for (const error of [duplicate, new HttpError(422, candidate.content, candidate), new Error(upload.raw)]) {
      const safe = handoffError(error, false);
      expect(safe.message).not.toContain(candidate.content);
      expect(safe.details).toBeUndefined();
      expect(safe.cause).toBeUndefined();
    }
  });
});
