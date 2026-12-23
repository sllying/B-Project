import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/pg-proxy";
import { beforeEach, describe, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { KnowledgeCommand, KnowledgeSource } from "@paperclipai/shared";
import { invisible } from "../coordination/context.js";
import { planDigest } from "../coordination/plan-rules.js";
import { requireFinalize } from "./access.js";
import type { KnowledgeContext } from "./context.js";
import { preview, record } from "./decisions.js";
import { govern } from "./governance.js";
import { decisionHistory } from "./impact.js";
import { knowledgeService } from "./index.js";
import { signedSource, signedSources, visibleSources } from "./sources.js";

// Exercise the entry points and real Drizzle statements without starting a
// database. P2 and the domain handlers have separate authorization tests.
vi.mock("../coordination/access.js", () => ({
  async withCoordination(
    ctx: KnowledgeContext, _actor: unknown, _revision: unknown, _write: boolean,
    run: (ctx: KnowledgeContext) => Promise<unknown>, finish?: (result: unknown, expiry: string) => unknown,
  ) {
    const result = await run(ctx);
    return finish ? finish(result, expiry) : result;
  },
}));
vi.mock("../industry/access.js", () => ({
  lockedQuote: async (ctx: KnowledgeContext, quoteId: string) => ({ ...ctx, quoteId }),
}));
vi.mock("../quote-access.js", () => ({ accessFor: vi.fn() }));
vi.mock("./access.js", async (load) => ({ ...await load<typeof import("./access.js")>(), requireFinalize: vi.fn() }));
vi.mock("./sources.js", async (load) => ({
  ...await load<typeof import("./sources.js")>(), signedSource: vi.fn(), signedSources: vi.fn(), visibleSources: vi.fn(),
}));
vi.mock("./decisions.js", () => ({ preview: vi.fn(), record: vi.fn() }));
vi.mock("./governance.js", () => ({ govern: vi.fn() }));
vi.mock("./impact.js", () => ({ decisionHistory: vi.fn() }));

const actor = { companyId: randomUUID(), userId: randomUUID(), sessionId: randomUUID() };
const generation = randomUUID();
const revision = "a".repeat(64);
const expiry = "2026-03-01T10:00:00.000Z";
const instant = "2026-02-01T00:00:00.000Z";
const quoteId = randomUUID();
const line = { quoteId, lineId: randomUUID(), lineVersion: 4 };
const source: KnowledgeSource = { ...line, evidenceVersionDigest: "b".repeat(64), evidenceDigest: "c".repeat(64) };
const signed = { ...source, lineNo: 1, quantity: 2, product: "private-sku", unit: "private-unit", customer: "d".repeat(64) };
const key = randomUUID();
const id = randomUUID();
const targetId = randomUUID();
const propose = {
  action: "propose", ...line, minQuantity: 1, maxQuantity: 50, customerScope: "source", outcome: "allow",
  effectiveFrom: instant, effectiveUntil: null, supersedesVersionId: null, evidenceVerified: true, boundaryVerified: true,
} as const satisfies KnowledgeCommand;

function harness(role: "owner" | "operator", respond: (sql: string, params: unknown[]) => unknown[] = () => []) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const tx = drizzle(async (sql, params) => {
    calls.push({ sql, params });
    return { rows: respond(sql, params) };
  });
  const member = { role, userId: actor.userId, generation };
  const ctx = {
    ...member, member, tx, quoteId, companyId: actor.companyId, issueId: randomUUID(), quoteVersion: 9,
    viewerRevision: revision, accessExpiresAt: null,
  };
  return { calls, service: knowledgeService(ctx as unknown as Db) };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(signedSource).mockResolvedValue(signed);
  vi.mocked(signedSources).mockResolvedValue([signed]);
  vi.mocked(decisionHistory).mockResolvedValue({ decisions: [], moreDecisions: false });
});

describe("knowledge receipt admission", () => {
  it("reports aborted lock conflicts without replaying, and preserves receipt lookup for uncertain writes", async () => {
    for (const [code, status] of [["55P03", 409], ["40P01", 409], ["CONNECTION_CLOSED", 503]] as const) {
      const { service, calls } = harness("owner", (sql) => {
        if (sql.includes("receipt_taken")) return [{ taken: false }];
        if (sql.startsWith("insert")) throw Object.assign(new Error("private SQL"), { code });
        return [];
      });
      vi.mocked(govern).mockResolvedValueOnce({ targetId, version: 1 });
      await assert.rejects(service.command(actor, revision, propose, key), (error: Error & { status: number }) => {
        assert.equal(error.status, status);
        assert.doesNotMatch(error.message, /private SQL/);
        if (status === 503) assert.match(error.message, /原操作编号查询回执/);
        return true;
      });
      assert.equal(calls.filter(({ sql }) => sql.startsWith("insert")).length, 1);
    }
  });

  it("locks key before company and never admits an absent or invisible receipt", async () => {
    for (const taken of [true, false]) {
      const { calls, service } = harness("operator", (sql) => sql.includes("receipt_taken") ? [{ taken }] : []);
      await assert.rejects(service.receipt(actor, revision, propose, key), { status: 404 });
      if (taken) await assert.rejects(service.command(actor, revision, propose, key), { status: 404 });
      assert.match(calls[0].sql, /pg_advisory_xact_lock/);
      assert.match(calls[1].sql, /knowledge\.lock_company/);
      assert.deepEqual(calls[2].params, [actor.companyId, actor.userId, generation, calls[0].params[0]]);
      assert.ok(calls.every(({ sql }) => sql.trim().startsWith("select")));
      assert.ok(!JSON.stringify(calls).includes(key));
    }
    assert.equal(vi.mocked(govern).mock.calls.length, 0);
    assert.equal(vi.mocked(record).mock.calls.length, 0);
  });

  it("appends once, reauthorizes both paths, and rejects changed inputs and changed evidence", async () => {
    const hash = planDigest(["knowledge.v1", revision, propose]);
    let saved = false;
    const { calls, service } = harness("operator", (sql) => {
      if (sql.includes("receipt_taken")) return [{ taken: saved }];
      if (sql.startsWith("insert")) {
        saved = true;
        return [[id]];
      }
      if (saved && sql.includes('from "knowledge"."receipts"')) {
        return [[id, quoteId, propose.action, hash, generation, targetId, 1]];
      }
      if (sql.includes('from "knowledge"."candidates"')) {
        return [[line.lineId, line.lineVersion, source.evidenceVersionDigest, source.evidenceDigest]];
      }
      return [];
    });
    vi.mocked(govern).mockResolvedValue({ targetId, version: 1 });
    const first = await service.command(actor, revision, propose, key);
    assert.deepEqual(first, { id, targetId, version: 1, replayed: false });
    const insert = calls.at(-1)!;
    assert.ok(insert.params.includes(hash));
    assert.ok(!JSON.stringify(insert).includes(key));
    assert.ok(!JSON.stringify(insert).includes(actor.sessionId));
    for (const run of [service.receipt, service.command]) {
      assert.deepEqual(await run(actor, revision, propose, key), { ...first, replayed: true });
      await assert.rejects(run(actor, revision, { ...propose, minQuantity: 2 }, key), { status: 409 });
      vi.mocked(requireFinalize).mockRejectedValueOnce(invisible());
      await assert.rejects(run(actor, revision, propose, key), { status: 404 });
      vi.mocked(signedSource).mockResolvedValueOnce({ ...signed, evidenceDigest: "e".repeat(64) });
      await assert.rejects(run(actor, revision, propose, key), { status: 404 });
    }
    assert.equal(vi.mocked(govern).mock.calls.length, 1);
    assert.equal(calls.filter(({ sql }) => sql.startsWith("insert")).length, 1);
  });

  it("requires a revision and live owner authority before looking up a positive decision", async () => {
    const command = { action: "confirm", ...line, previewDigest: "f".repeat(64), previewedAt: instant };
    const { service, calls } = harness("operator");
    await assert.rejects(service.receipt(actor, "", command, key), { status: 412 });
    await assert.rejects(service.receipt(actor, revision, command, key), { status: 404 });
    await assert.rejects(service.preview(actor, revision, { ...line, mode: "current" }), { status: 404 });
    assert.ok(!calls.some(({ sql }) => sql.includes("receipts")));
    assert.equal(vi.mocked(record).mock.calls.length, 0);
    assert.equal(vi.mocked(preview).mock.calls.length, 0);
  });

  it("acknowledges an old confirm only for its original decision, without rerunning the check", async () => {
    const command = { action: "confirm", ...line, previewDigest: "f".repeat(64), previewedAt: instant };
    const hash = planDigest(["knowledge.v1", revision, command]);
    let visible = true;
    const { service, calls } = harness("owner", (sql) => {
      if (sql.includes('from "knowledge"."receipts"')) return [[id, quoteId, "confirm", hash, generation, targetId, 1]];
      if (visible && sql.includes('from "knowledge"."decisions"')) {
        return [[line.lineId, line.lineVersion, source.evidenceVersionDigest, source.evidenceDigest]];
      }
      return [];
    });
    for (const run of [service.command, service.receipt]) {
      assert.deepEqual(await run(actor, revision, command, key), { id, targetId, version: 1, replayed: true });
      assert.deepEqual(calls.at(-1)?.params, [actor.companyId, quoteId, targetId, actor.userId, generation, command.previewDigest]);
    }
    visible = false;
    await assert.rejects(service.receipt(actor, revision, command, key), { status: 404 });
    assert.equal(vi.mocked(record).mock.calls.length, 0);
    assert.equal(vi.mocked(preview).mock.calls.length, 0);
    assert.ok(calls.every(({ sql }) => sql.trim().startsWith("select")));
  });

  it("keeps historical previews read-only and validates the input and final viewer projection", async () => {
    const { service, calls } = harness("owner");
    const input = { ...line, mode: "historical", effectiveAt: instant, knownAt: instant } as const;
    await assert.rejects(service.preview(actor, revision, { ...input, customer: signed.customer }), { status: 422 });
    assert.equal(calls.length, 0);
    vi.mocked(preview).mockResolvedValue({
      companyId: actor.companyId, viewerRevision: revision, accessExpiresAt: null, source,
      effectiveAt: instant, knownAt: instant, mode: "historical", previewedAt: expiry, previewDigest: null,
      status: "allow", versionIds: [targetId], conflict: null,
    });
    const result = await service.preview(actor, revision, input);
    assert.equal(result.previewDigest, null);
    assert.equal(result.accessExpiresAt, expiry);
    assert.deepEqual(vi.mocked(preview).mock.calls[0][1], input);
    assert.equal(calls.length, 1);
    assert.match(calls[0].sql, /knowledge\.lock_company/);
    assert.equal(vi.mocked(record).mock.calls.length, 0);
  });
});

describe("knowledge board", () => {
  it("keeps local and cross-quote pending work ahead of a full history and omits inaccessible links", async () => {
    const pending = randomUUID();
    const cross = randomUUID();
    const hidden = randomUUID();
    const otherQuote = randomUUID();
    const proposer = randomUUID();
    function row(candidateId: string, origin: string, closed = false) {
      return [
        actor.companyId, candidateId, origin, line.lineId, line.lineVersion, source.evidenceVersionDigest,
        source.evidenceDigest, proposer, generation, closed ? "rejected" : "pending", closed ? 2 : 1,
        instant, closed ? instant : null, signed.customer, "allow", 1, 50, instant, null, hidden,
      ];
    }
    const { service } = harness("owner", (sql, params) => {
      if (!sql.includes('from "knowledge"."candidates"') || sql.includes("join") || !sql.includes("limit")) return [];
      if (sql.includes('"status" <>')) return Array.from({ length: Number(params.at(-1)) }, () => row(randomUUID(), quoteId, true));
      return sql.includes('"quote_id" <>') ? [row(cross, otherQuote), row(hidden, otherQuote)] : [row(pending, quoteId)];
    });
    vi.mocked(visibleSources).mockImplementation(async (_, rows) =>
      new Map(rows.filter((item) => item.id !== hidden).map((item) => [item.id, { ...source, quoteId: item.quoteId }])));
    const result = await service.board(actor, quoteId);
    assert.equal(result.accessExpiresAt, expiry);
    assert.equal(result.moreCandidates, true);
    assert.deepEqual(result.candidates.filter((c) => c.canReview).map((c) => c.id), [pending, cross]);
    assert.ok(result.candidates.some((c) => c.status === "rejected"));
    for (const value of [hidden, signed.customer, signed.product, signed.unit, proposer, generation]) {
      assert.ok(!JSON.stringify(result).includes(value));
    }
  });

  it("scopes every non-owner list to this source, proposer and membership without reading decisions", async () => {
    const { service, calls } = harness("operator");
    vi.mocked(visibleSources).mockResolvedValue(new Map());
    const result = await service.board(actor, quoteId);
    assert.equal(result.canManage, false);
    assert.equal(vi.mocked(decisionHistory).mock.calls.length, 0);
    for (const { params } of calls.filter(({ sql }) => sql.includes('from "knowledge"."candidates"'))) {
      for (const value of [actor.companyId, quoteId, actor.userId, generation]) assert.ok(params.includes(value));
    }
  });
});
