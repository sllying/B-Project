import { randomUUID } from "node:crypto";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { knowledgeCandidates, knowledgeVersions } from "@paperclipai/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { accessFor } from "../quote-access.js";
import type { KnowledgeContext } from "./context.js";
import { govern } from "./governance.js";
import { proposalValues, proposedRule, verifyBasis, type Candidate } from "./proposals.js";
import { signedSource, visibleSources, type SignedSource } from "./sources.js";
import { resolveKnowledgeRules, type KnowledgeRuleVersion } from "./scope.js";
import { checkReplacement, replayPublication } from "./versions.js";

vi.mock("./sources.js", () => ({ signedSource: vi.fn(), visibleSources: vi.fn() }));
vi.mock("../quote-access.js", () => ({ accessFor: vi.fn() }));

const jan = "2026-01-01T00:00:00.000Z";
const feb = "2026-02-01T00:00:00.000Z";
const mar = "2026-03-10T00:00:00.000Z";
const apr = "2026-04-01T00:00:00.000Z";
const companyId = randomUUID();
const quoteId = randomUUID();
const source: SignedSource = {
  quoteId, lineId: randomUUID(), lineNo: 1, lineVersion: 4, product: "A", unit: "m", quantity: 75,
  customer: "a".repeat(64), evidenceDigest: "b".repeat(64), evidenceVersionDigest: "c".repeat(64),
};
const proposer = { companyId, quoteId, role: "operator", userId: randomUUID(), generation: randomUUID() } as const;
const owner = { companyId, quoteId, role: "owner", userId: randomUUID(), generation: randomUUID() } as const;
const verified = { evidenceVerified: true, boundaryVerified: true } as const;
const propose = {
  ...verified, action: "propose", quoteId, lineId: source.lineId, lineVersion: 4, customerScope: "source",
  outcome: "hold", minQuantity: 80, maxQuantity: 150, effectiveFrom: feb, effectiveUntil: null,
  supersedesVersionId: null,
} as const;
const candidate: Candidate = {
  ...proposalValues(proposer, propose, source), id: randomUUID(), status: "pending", version: 1,
  createdAt: new Date(feb), decidedAt: null, decidedByUserId: null, decidedGeneration: null,
};
const pending = { quoteId, candidateId: candidate.id, expectedVersion: 1 } as const;
const approve = { ...verified, ...pending, action: "approve" } as const;
const next = { ...proposedRule(candidate, new Date(mar)), versionId: candidate.id };
const old: KnowledgeRuleVersion = Object.freeze({
  ...next, versionId: randomUUID(), conclusion: { outcome: "allow" }, effectiveFrom: jan, knownFrom: jan,
  scope: { ...next.scope, minQuantity: 1, maxQuantity: 100 },
});
type Version = typeof knowledgeVersions.$inferSelect;
const published: Version = {
  id: old.versionId, companyId, ruleType: "purchase_commitment", domain: "procurement", authority: 2,
  product: source.product, unit: source.unit, minQuantity: 1, maxQuantity: 100, customerDigest: source.customer,
  outcome: "allow", effectiveFrom: new Date(jan), effectiveUntil: null, knownFrom: new Date(jan),
  knownUntil: null, supersedesVersionId: null, revokedByUserId: null, revokedGeneration: null,
};

function columns<T extends object>(table: typeof knowledgeCandidates | typeof knowledgeVersions, value: T) {
  return Object.keys(getTableColumns(table)).map((key) => value[key as keyof T]);
}

// Exercise Drizzle's actual SQL bindings without starting a database. The
// proxy supplies the results of reads and the expected trigger-owned counters.
function capture(
  actor: Pick<KnowledgeContext, "companyId" | "quoteId" | "role" | "userId" | "generation"> = owner,
  row = candidate, rules: Version[] = [], failure?: "hidden" | "lostAccess" | "conflict",
) {
  const calls: { sql: string; params: unknown[] }[] = [];
  let hidden = failure === "hidden";
  const tx = drizzle(async (sql, params) => {
    calls.push({ sql, params });
    if (sql.startsWith('insert into "knowledge"."candidates"')) return { rows: [[row.id, 1]] };
    if (sql.startsWith("update") && failure) {
      hidden = failure === "lostAccess";
      return { rows: [] };
    }
    if (sql.startsWith('update "knowledge"."candidates"')) return { rows: [[row.id, 2]] };
    if (sql.startsWith('update "knowledge"."versions"')) return { rows: [[row.id]] };
    if (sql.includes('from "quotes"')) return { rows: [[quoteId, companyId, proposer.userId]] };
    if (sql.includes('inner join "knowledge"."versions"')) {
      return { rows: rules.map((rule) => [
        companyId, rule.id, quoteId, source.lineId, source.lineVersion, source.evidenceVersionDigest,
        source.evidenceDigest, proposer.userId, proposer.generation, ...columns(knowledgeVersions, rule),
      ]) };
    }
    if (sql.includes('from "knowledge"."candidates"')) {
      // 0528 applies candidate_decide as well as candidate_read to locking reads.
      if (hidden || (row.status !== "pending" && sql.includes("for update"))) return { rows: [] };
      return { rows: [sql.startsWith('select "version"') ? [row.version] : columns(knowledgeCandidates, row)] };
    }
    if (sql.includes('from "knowledge"."versions"')) return { rows: rules.map((r) => columns(knowledgeVersions, r)) };
    throw new Error("Unexpected database operation");
  });
  const ctx = {
    ...actor, tx, member: actor, issueId: randomUUID(), quoteVersion: 5, now: async () => new Date(mar),
    memberFor: vi.fn(async () => proposer), issue: vi.fn(),
  } as unknown as KnowledgeContext;
  return { ctx, calls, writes: () => calls.filter(({ sql }) => !sql.startsWith("select")) };
}

describe("private procurement governance", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(signedSource).mockResolvedValue(source);
    vi.mocked(accessFor).mockResolvedValue({
      capabilities: { finalize: true }, accessExpiresAt: null,
    } as Awaited<ReturnType<typeof accessFor>>);
  });

  it("binds only the signed selectors, evidence and actor, leaving recognition and status to the database", async () => {
    const { ctx, writes } = capture(proposer);
    expect(await govern(ctx, propose)).toEqual({ targetId: candidate.id, version: 1 });
    expect(writes()).toHaveLength(1);
    expect(writes()[0].params).toEqual([
      companyId, quoteId, source.lineId, source.lineVersion, source.evidenceVersionDigest, source.evidenceDigest,
      source.product, source.unit, source.customer, 80, 150, "hold", feb, null, null, proposer.userId, proposer.generation,
    ]);
    const all = proposalValues(proposer, { ...propose, customerScope: "all" }, source);
    expect(all.customerDigest).toBeNull();
    expect(all).not.toHaveProperty("quantity");
    expect(all).not.toHaveProperty("knownFrom");
    expect(() => proposalValues(proposer, propose, { ...source, lineVersion: 5 })).toThrow();
  });

  it("allows only the original membership to withdraw and only another owner to decide", async () => {
    const withdraw = { ...pending, action: "withdraw" } as const;
    const reject = { ...pending, action: "reject" } as const;
    for (const [actor, command] of [
      [owner, withdraw], [{ ...proposer, generation: randomUUID() }, withdraw],
      [proposer, reject], [{ ...owner, userId: proposer.userId }, reject],
      [{ ...owner, userId: proposer.userId }, approve], [{ ...owner, role: "viewer" }, approve],
    ] as const) {
      const { ctx, writes } = capture(actor);
      await expect(govern(ctx, command)).rejects.toMatchObject({ status: 404 });
      expect(writes()).toEqual([]);
    }
    for (const [actor, command, status] of [[proposer, withdraw, "withdrawn"], [owner, reject, "rejected"]] as const) {
      const { ctx, writes } = capture(actor);
      expect(await govern(ctx, command)).toEqual({ targetId: candidate.id, version: 2 });
      expect(writes()[0].params).toEqual([status, companyId, quoteId, candidate.id, "pending", 1]);
    }
  });

  it("reports a stale decision only to an authorized reviewer or the original proposer", async () => {
    const withdraw = { ...pending, action: "withdraw" } as const;
    const reject = { ...pending, action: "reject" } as const;
    for (const status of ["approved", "rejected", "withdrawn"] as const) {
      const decided = { ...candidate, status, version: 2 };
      for (const [actor, command] of [[owner, approve], [owner, reject], [proposer, withdraw]] as const) {
        const { ctx, writes } = capture(actor, decided);
        await expect(govern(ctx, command)).rejects.toMatchObject({ status: 412 });
        expect(writes()).toHaveLength(0);
      }
      await expect(govern(capture(owner, decided, [], "hidden").ctx, approve)).rejects.toMatchObject({ status: 404 });
      await expect(govern(capture({ ...owner, userId: proposer.userId }, decided).ctx, reject))
        .rejects.toMatchObject({ status: 404 });
      await expect(govern(capture({ ...proposer, generation: randomUUID() }, decided).ctx, withdraw))
        .rejects.toMatchObject({ status: 404 });
    }
    expect(signedSource).not.toHaveBeenCalled();
  });

  it("distinguishes lost source access from a competing decision or revocation at update time", async () => {
    const reject = { ...pending, action: "reject" } as const;
    const revoke = { action: "revoke", quoteId, versionId: candidate.id, expectedVersion: 2 } as const;
    for (const [failure, status] of [["lostAccess", 404], ["conflict", 409]] as const) {
      const review = capture(owner, candidate, [], failure);
      const close = capture(owner, { ...candidate, status: "approved", version: 2 }, [], failure);
      await expect(govern(review.ctx, reject)).rejects.toMatchObject({ status });
      await expect(govern(close.ctx, revoke)).rejects.toMatchObject({ status });
      expect(review.writes()).toHaveLength(1);
      expect(close.writes()).toHaveLength(1);
    }
  });

  it("rechecks the proposer, evidence and complete graph before a single guarded approval", async () => {
    const { ctx, calls, writes } = capture();
    expect(await govern(ctx, approve)).toEqual({ targetId: candidate.id, version: 2 });
    expect(ctx.memberFor).toHaveBeenCalledWith(proposer.userId);
    expect(ctx.issue).toHaveBeenCalledWith(ctx.issueId, true, proposer);
    expect(accessFor).toHaveBeenCalledWith(ctx.tx, expect.objectContaining({ id: quoteId }), proposer);
    expect(signedSource).toHaveBeenCalledWith(ctx, source.lineId, 4);
    expect(calls[0].sql).not.toContain("for update");
    expect(calls[0].params).toEqual([companyId, quoteId, candidate.id]);
    expect(calls.at(-2)?.params).toEqual([companyId, "purchase_commitment", feb, 1025]);
    expect(writes()).toHaveLength(1);
    expect(writes()[0].params).toEqual(["approved", companyId, quoteId, candidate.id, "pending", 1]);
  });

  it("does not publish stale, re-enrolled, unauthorized or changed evidence", async () => {
    for (const patch of [
      { version: 2 }, { quoteId: randomUUID() }, { proposerGeneration: randomUUID() },
      { evidenceVersionDigest: source.evidenceDigest }, { product: "B" }, { unit: "M" },
      { customerDigest: "d".repeat(64) }, { evidenceDigest: "e".repeat(64) },
    ]) {
      const { ctx, writes } = capture(owner, { ...candidate, ...patch });
      await expect(govern(ctx, approve)).rejects.toThrow();
      expect(writes()).toEqual([]);
    }
    vi.mocked(accessFor).mockResolvedValueOnce({
      capabilities: { finalize: false }, accessExpiresAt: null,
    } as Awaited<ReturnType<typeof accessFor>>);
    const { ctx, writes } = capture();
    await expect(govern(ctx, approve)).rejects.toMatchObject({ status: 404 });
    expect(writes()).toEqual([]);
    expect(() => verifyBasis(candidate, { ...source, lineId: randomUUID() })).toThrow();
  });

  it("requires a visible open replacement target twice and never updates the original", async () => {
    const supersedesVersionId = published.id;
    const first = capture(proposer, candidate, [published]);
    vi.mocked(visibleSources).mockResolvedValue(new Map([[published.id, source]]));
    await govern(first.ctx, { ...propose, supersedesVersionId });
    expect(first.writes()[0].params).toContain(published.id);
    const review = capture(owner, { ...candidate, supersedesVersionId }, [published]);
    vi.mocked(visibleSources).mockResolvedValue(new Map());
    await expect(govern(review.ctx, approve)).rejects.toMatchObject({ status: 404 });
    expect(review.writes()).toHaveLength(0);
    vi.mocked(visibleSources).mockResolvedValue(new Map([[published.id, source]]));
    await govern(review.ctx, approve);
    expect(review.writes()).toHaveLength(1);
    expect(review.writes()[0].params).not.toContain(published.id);
  });

  it("closes only the recognition interval on owner revocation", async () => {
    const { ctx, calls, writes } = capture(owner, { ...candidate, status: "approved", version: 2 });
    const revoke = { action: "revoke", quoteId, versionId: candidate.id, expectedVersion: 2 } as const;
    await expect(govern(capture(proposer).ctx, revoke)).rejects.toMatchObject({ status: 404 });
    const hidden = capture(owner, { ...candidate, status: "approved", version: 2 }, [], "hidden");
    await expect(govern(hidden.ctx, revoke)).rejects.toMatchObject({ status: 404 });
    expect(hidden.writes()).toHaveLength(0);
    expect(await govern(ctx, revoke)).toEqual({ targetId: candidate.id, version: 3 });
    expect(calls[0].params).toEqual([companyId, quoteId, candidate.id, "approved"]);
    expect(calls[0].sql).not.toContain("for update");
    expect(writes()).toHaveLength(1);
    expect(writes()[0].sql).toContain('set "known_until" = clock_timestamp() where');
    expect(writes()[0].sql).toContain('"known_until" is null');
    expect(writes()[0].params).toEqual([companyId, "purchase_commitment", candidate.id]);
  });

  it("aborts approval on a future partition work overflow without returning any rule data", async () => {
    const rules = Array.from({ length: 264 }, (_, i) => ({
      ...published, id: randomUUID(), customerDigest: i < 200 ? null : i.toString(16).padStart(64, "0"),
      effectiveFrom: new Date(apr),
    }));
    const { ctx, writes } = capture(owner, { ...candidate, customerDigest: null }, rules);
    await expect(govern(ctx, approve)).rejects.toMatchObject({
      status: 409, details: { code: "knowledge_rule_limit" },
    });
    expect(writes()).toHaveLength(0);
  });
});

describe("publication replay", () => {
  it("replays both inclusive extrema and rejects malformed selectors or empty windows", async () => {
    const full = { ...candidate, minQuantity: 1, maxQuantity: 2147483647, effectiveUntil: new Date(mar) };
    const rule = { ...proposedRule(full, new Date(mar)), versionId: candidate.id };
    await replayPublication(rule, async () => []);
    expect(rule).toMatchObject({
      ruleType: "purchase_commitment", authority: 2, conclusion: { outcome: "hold" },
      scope: { domain: "procurement", region: null, minQuantity: 1, maxQuantity: 2147483647 },
    });
    for (const patch of [
      { minQuantity: 0 }, { maxQuantity: 2147483648 }, { customerDigest: "invalid" },
      { effectiveUntil: new Date(feb) }, { product: " " }, { unit: "" },
    ]) expect(() => proposedRule({ ...full, ...patch }, new Date(mar))).toThrow();
  });

  it("accepts a real conflict and a retroactive local replacement without editing the prior window", async () => {
    const replacement = { ...next, supersedesVersionId: old.versionId };
    checkReplacement(replacement, old);
    await replayPublication(next, async () => [old]);
    await replayPublication(replacement, async () => [old]);
    const query = { ...next, effectiveAt: feb, knownAt: mar, scope: { ...next.scope, minQuantity: 1 } };
    expect(resolveKnowledgeRules([old, next], query)[1].status).toBe("conflict");
    const graph = [old, replacement];
    expect(resolveKnowledgeRules(graph, { ...query, knownAt: feb })[0].versionIds).toEqual([old.versionId]);
    expect(resolveKnowledgeRules(graph, query).map((cell) =>
      [cell.scope.minQuantity, cell.scope.maxQuantity, cell.versionIds])).toEqual([
      [1, 79, [old.versionId]], [80, 100, [candidate.id]], [101, 150, [candidate.id]],
    ]);
    expect(old.knownUntil).toBeNull();
  });

  it("requires a named unrevoked peer with both time and scope intersection", () => {
    const replacement = { ...next, supersedesVersionId: old.versionId };
    for (const patch of [
      { versionId: randomUUID() }, { companyId: randomUUID() }, { ruleType: "other" },
      { knownUntil: mar }, { effectiveUntil: feb }, { scope: { ...old.scope, maxQuantity: 79 } },
      { scope: { ...old.scope, unit: "M" } }, { scope: { ...old.scope, customer: "f".repeat(64) } },
    ]) expect(() => checkReplacement(replacement, { ...old, ...patch })).toThrow();
    checkReplacement(replacement, { ...old, scope: { ...old.scope, maxQuantity: 80 } });
  });

  it("checks a future simultaneous peak even for unrelated products, without counting adjacent periods twice", async () => {
    const other = { ...old, scope: { ...old.scope, product: "B" } };
    const ongoing = Array.from({ length: 1023 }, (_, i) => ({ ...other, versionId: String(i) }));
    const future = { ...other, versionId: "future", effectiveFrom: apr };
    await expect(replayPublication(next, async () => [...ongoing, future])).rejects.toMatchObject({
      details: { code: "knowledge_rule_limit" },
    });
    await replayPublication(next, async () => [...ongoing.map((v) => ({ ...v, effectiveUntil: apr })), future]);
  });

  it("never splits a simultaneous graph at the read limit or ignores a cycle outside the proposed SKU", async () => {
    const first = Array.from({ length: 2 }, (_, i) => ({ ...old, versionId: String(i), effectiveUntil: apr }));
    const later = Array.from({ length: 1024 }, (_, i) => ({
      ...old, versionId: String(i + 2), effectiveFrom: apr, scope: { ...old.scope, product: "B" },
    }));
    const load = vi.fn(async (from: string, limit: number) =>
      (from === feb ? [...first, ...later] : later).slice(0, limit));
    await expect(replayPublication(next, load)).rejects.toMatchObject({ details: { code: "knowledge_rule_limit" } });
    expect(load.mock.calls).toEqual([[feb, 1025], [apr, 1025]]);
    await expect(replayPublication(next, async () => [
      { ...later[0], supersedesVersionId: later[1].versionId },
      { ...later[1], supersedesVersionId: later[0].versionId },
    ])).rejects.toThrow(/Cyclic/);
  });
});
