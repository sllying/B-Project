import { createHash } from "node:crypto";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { describe, expect, it, vi } from "vitest";
import { companyMemberships, type Db } from "@paperclipai/db";
import { knowledgeLineSchema, knowledgeSourceSchema } from "@paperclipai/shared";
import { withCoordination } from "../coordination/access.js";
import { viewerRevision } from "../coordination/context.js";
import { lockedQuote } from "../industry/access.js";
import { requireFinalize, requireOwner, requireProposer } from "./access.js";
import type { KnowledgeContext } from "./context.js";
import { projectLine, projectSource, signedSource, signedSources, visibleSources } from "./sources.js";

vi.mock("../../middleware/logger.js", () => ({ logger: { warn: vi.fn() } }));

const id = (n: number) => "10000000-0000-4000-8000-" + String(n).padStart(12, "0");
const actor = { companyId: id(1), userId: "reviewer", sessionId: "session" };
const quoteId = id(2), issueId = id(3), lineId = id(4), generation = id(5);
const otherQuote = id(6), otherIssue = id(0), proposer = "proposer", proposerGeneration = id(8);
const source = { version: "v1", source: "文档/\"引用\"", originalSku: "original" };
const now = new Date("2026-03-15T00:00:00Z");
const expiry = new Date(+now + 5_000);
const sha = (...values: string[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");

type Options = {
  role?: "owner" | "operator" | "admin" | "viewer";
  readOnly?: boolean; expire?: boolean; hidden?: boolean; revoked?: boolean; unavailable?: boolean;
  implicitCreator?: boolean; open?: boolean; busy?: boolean;
  customer?: string; evidence?: unknown; quantity?: number | null; noLine?: boolean;
};

// Use the real P2 transaction, native Issue policy and P1 grant evaluator.
// Only the SQL transport is substituted, with no user or external data.
function fixture(options: Options = {}) {
  const calls: string[] = [];
  let committing = false;
  const tx = drizzle(async (sql, params) => {
    calls.push(sql);
    const participant = params.includes(proposer);
    const role = participant ? "operator" : options.role ?? "owner";
    const userId = participant ? proposer : actor.userId;
    const foreign = params.includes(otherQuote) || params.includes(otherIssue);
    if (sql.includes("from pg_roles")) return { rows: [{ role: "bproject_app", safe: true }] };
    if (sql.includes('from "session"')) return { rows: [[actor.sessionId]] };
    if (sql.includes("set_config('bproject.session_id'")) return { rows: [] };
    if (sql.includes("extract(epoch from clock_timestamp())")) {
      return { rows: [{ ms: String(options.expire && committing ? +expiry : +now) }] };
    }
    if (sql.includes('from "company_memberships"') && !sql.includes('from "quotes"') && !sql.includes('from "issues"')) {
      if (sql.includes("for share")) return { rows: [[role]] };
      if (sql.startsWith('select "quote_access_generation"')) return { rows: [[participant ? proposerGeneration : generation]] };
      const member = { membershipRole: role, status: "active", principalId: userId };
      return { rows: [Object.keys(getTableColumns(companyMemberships)).map((key) => Reflect.get(member, key) ?? null)] };
    }
    if (sql.includes('from "issues"')) {
      const issue = foreign ? otherIssue : issueId;
      if (/for (share|update)/.test(sql)) {
        if (sql.includes("nowait")) {
          expect(params).toEqual(expect.arrayContaining([actor.companyId, otherQuote, "finalized"]));
          expect(sql).toContain("knowledge.source_visible");
          expect(sql).toContain('"issues"."hidden_at" is null');
          if (options.hidden) return { rows: [] };
          if (options.busy) throw Object.assign(new Error("locked"), { code: "55P03" });
          return { rows: [[issue]] };
        }
        if (foreign && options.unavailable) throw new Error("transport failure");
        if (foreign && (options.hidden || (options.revoked && committing))) return { rows: [] };
        return { rows: [[issue, actor.companyId, null, null, "done", "company", null, null, null, null, null]] };
      }
      if (sql.includes('"origin_kind"')) return { rows: [[issue, actor.companyId, "manual", null, "company"]] };
      if (sql.includes('"status_version"')) return { rows: [[null, null, null, 0, null, 1, now]] };
      return { rows: [[issue]] };
    }
    if (sql.includes('from "quotes"')) {
      if (sql.includes('left join "quote_grants"')) {
        if (options.implicitCreator) return { rows: [[null, null, null]] };
        return { rows: [[userId, options.readOnly ? ["read"] : ["read", "finalize"], expiry]] };
      }
      if (params.includes("finalized") && options.open) return { rows: [] };
      if (sql.startsWith('select "issue_id"')) return { rows: [[foreign ? otherIssue : issueId]] };
      if (sql.startsWith('select "customer"')) return { rows: [[options.customer ?? " Cafe\u0301 "]] };
      if (sql.includes("for share")) return { rows: [[7]] };
      return { rows: [[foreign ? otherQuote : quoteId, actor.companyId, options.implicitCreator ? userId : "creator"]] };
    }
    if (sql.includes('from "quote_lines"')) {
      expect(params).toEqual(expect.arrayContaining([actor.companyId, foreign ? otherQuote : quoteId, "accepted", "corrected"]));
      expect(sql).toContain("for share");
      if (options.noLine) return { rows: [] };
      const row: unknown[] = [lineId, 3, options.evidence ?? source];
      if (sql.includes('"sku"')) row.push(1, " SKU-e\u0301 ", "pe\u0301", options.quantity === undefined ? 14 : options.quantity);
      return { rows: [row] };
    }
    throw new Error("Unexpected query " + sql);
  });
  const db = Object.assign(tx, { transaction: (run: (conn: unknown) => Promise<unknown>) => run(tx) }) as unknown as Db;
  const run = <T>(fn: (ctx: KnowledgeContext) => Promise<T>, write = false) =>
    withCoordination(db, actor, viewerRevision(actor, generation), write, async (ctx) => {
      const quote = await lockedQuote(ctx, quoteId, write);
      await requireFinalize(quote);
      const result = await fn(quote);
      committing = true;
      return result;
    });
  return { run, calls };
}

function candidate(quote = quoteId) {
  const key = [actor.companyId, quote, lineId, "3", source.version];
  return {
    id: id(9), companyId: actor.companyId, quoteId: quote, lineId, lineVersion: 3,
    evidenceVersionDigest: sha("bproject.knowledge.evidence.version.v1", ...key),
    evidenceDigest: sha("bproject.knowledge.evidence.v1", ...key, source.source, source.originalSku),
    proposerUserId: actor.userId, proposerGeneration: generation,
  };
}

describe("knowledge source authority", () => {
  it("requires current finalize even for an administrator and tracks grant expiry through commit", async () => {
    for (const role of ["viewer", "operator", "admin"] as const) {
      const { run, calls } = fixture({ role, readOnly: true });
      await expect(run(signedSources)).rejects.toMatchObject({ status: 404 });
      expect(calls.join(" ")).not.toMatch(/quote_lines|"customer"/);
    }
    await expect(fixture({ role: "operator", expire: true }).run(signedSources)).rejects.toMatchObject({ status: 404 });
  });

  it("denies an open quote and a creator with only implicit read before loading any evidence", async () => {
    for (const options of [{ open: true }, { implicitCreator: true, role: "operator" }] as const) {
      const { run, calls } = fixture(options);
      await expect(run(signedSources)).rejects.toMatchObject({ status: 404 });
      expect(calls.join(" ")).not.toMatch(/quote_lines|"customer"/);
    }
  });

  it("rechecks a different proposer's generation and finalize, including their commit deadline", async () => {
    const review = (ctx: KnowledgeContext) => requireProposer(ctx, proposer, proposerGeneration);
    await expect(fixture().run(review, true)).resolves.toBeUndefined();
    await expect(fixture({ role: "admin" }).run(review, true)).rejects.toMatchObject({ status: 404 });
    await expect(fixture().run((ctx) => requireProposer(ctx, actor.userId, id(99)), true)).rejects.toMatchObject({ status: 404 });
    await expect(fixture().run((ctx) => requireProposer(ctx, proposer, id(99)), true)).rejects.toMatchObject({ status: 404 });
    await expect(fixture({ readOnly: true }).run(review, true)).rejects.toMatchObject({ status: 404 });
    await expect(fixture({ expire: true }).run(review, true)).rejects.toMatchObject({ status: 404 });
  });

  it("derives NFC selectors from the exact signed line and exposes only the shared allowlist", async () => {
    const { run, calls } = fixture({ role: "operator" });
    const line = await run((ctx) => signedSource(ctx, lineId, 3));
    expect(line).toMatchObject({
      product: "SKU-é", unit: "pé", customer: sha("bproject.knowledge.customer.v1", actor.companyId, "Café"),
    });
    const expected = projectSource(candidate());
    expect(knowledgeSourceSchema.parse(projectSource(line))).toEqual(expected);
    expect(knowledgeLineSchema.parse(projectLine(line))).toEqual({ ...expected, lineNo: 1, quantity: 14 });
    expect(calls.join(" ")).not.toMatch(/quote_terms|pricing|correction|reason|supplement|quote_line_history|activity_log/);
    const [legacy] = await fixture({ evidence: { version: source.version, source: source.source } }).run(signedSources);
    expect(legacy.evidenceDigest).not.toEqual(line.evidenceDigest);
    expect(legacy.evidenceVersionDigest).toEqual(line.evidenceVersionDigest);
  });

  it("denies missing or stale lines and never converts an incomplete selector or evidence to a wildcard", async () => {
    await expect(fixture().run((ctx) => signedSource(ctx, lineId, 2))).rejects.toMatchObject({ status: 412 });
    await expect(fixture({ noLine: true }).run((ctx) => signedSource(ctx, lineId, 3))).rejects.toMatchObject({ status: 404 });
    for (const options of [{ quantity: null }, { quantity: 0 }, { customer: " " }, { evidence: { source: "ref" } }]) {
      await expect(fixture(options).run(signedSources)).rejects.toMatchObject({ status: 409 });
    }
  });

  it("limits a non-owner to exact references from their own generation and quote", async () => {
    const { run, calls } = fixture({ role: "operator" });
    const mine = candidate();
    const result = await run(async (ctx) => {
      expect(() => requireOwner(ctx)).toThrow();
      return visibleSources(ctx, [
        mine, { ...mine, id: id(10), proposerUserId: proposer }, { ...mine, id: id(11), proposerGeneration: id(11) },
        { ...candidate(otherQuote), id: id(12) }, { ...mine, id: id(13), companyId: id(13) },
        { ...mine, id: id(14), evidenceDigest: "f".repeat(64) }, { ...mine, id: id(15), lineVersion: 2 },
        { ...mine, id: id(16), evidenceVersionDigest: "f".repeat(64) },
      ]);
    });
    expect([...result]).toEqual([[mine.id, projectSource(mine)]]);
    expect(calls.filter((sql) => sql.includes('from "quote_lines"'))).toHaveLength(1);
    expect(calls.join(" ")).not.toContain("nowait");
  });

  it("propagates contention on an earlier source Issue without waiting after locking the target", async () => {
    const read = (ctx: KnowledgeContext) => visibleSources(ctx, [candidate(otherQuote)]);
    for (const write of [true, false]) {
      const { run, calls } = fixture({ busy: true });
      await expect(run(read, write)).rejects.toMatchObject({ cause: { code: "55P03" } });
      const locks = calls.filter((sql) => sql.includes('from "issues"') && sql.includes("for "));
      expect(locks).toHaveLength(2);
      expect(locks[0]).toContain(write ? "for update" : "for share");
      expect(locks[1]).toContain('for share of "issues" nowait');
      expect(calls.join(" ")).not.toContain("quote_lines");
    }
    expect((await fixture({ busy: true, hidden: true }).run(read)).size).toBe(0);
  });

  it("groups owner references by source, rechecks retained access, and propagates transport errors", async () => {
    const row = { ...candidate(otherQuote), proposerUserId: proposer, proposerGeneration };
    const read = (ctx: KnowledgeContext) => visibleSources(ctx, [row, { ...row, id: id(10) }]);
    const { run, calls } = fixture();
    expect([...(await run(read)).values()]).toEqual([projectSource(row), projectSource(row)]);
    expect(calls.filter((sql) => sql.includes("nowait"))).toHaveLength(1);
    expect(calls.filter((sql) => sql.includes('from "quote_lines"'))).toHaveLength(1);
    expect(calls.join(" ")).not.toMatch(/"sku"|"customer"|"quantity"|quote_terms|quote_line_history/);
    const hidden = fixture({ hidden: true });
    expect((await hidden.run(read)).size).toBe(0);
    expect(hidden.calls.join(" ")).not.toContain("quote_lines");
    await expect(fixture({ revoked: true }).run(read)).rejects.toMatchObject({ status: 404 });
    await expect(fixture({ unavailable: true }).run(read)).rejects.toThrow();
  });
});
