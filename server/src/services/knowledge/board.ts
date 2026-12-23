import { and, asc, desc, eq, inArray, isNull, ne } from "drizzle-orm";
import { knowledgeCandidates as candidates, knowledgeVersions as versions } from "@paperclipai/db";
import type { KnowledgeBoard, KnowledgeCandidate, KnowledgeSource } from "@paperclipai/shared";
import { invisible } from "../coordination/context.js";
import { projectRule, projectVersion, type KnowledgeContext } from "./context.js";
import { decisionHistory } from "./impact.js";
import { projectLine, signedSources, visibleSources } from "./sources.js";

// These are display windows only. Neither preview nor publication uses any
// of these queries to choose rules. Keep independent space for pending work,
// including other quotes that the owner can still open.
const localLimit = 40;
const otherLimit = 12;
const historyLimit = 20;
const basis = {
  companyId: candidates.companyId, id: candidates.id, quoteId: candidates.quoteId,
  lineId: candidates.lineId, lineVersion: candidates.lineVersion,
  evidenceVersionDigest: candidates.evidenceVersionDigest, evidenceDigest: candidates.evidenceDigest,
  proposerUserId: candidates.proposerUserId, proposerGeneration: candidates.proposerGeneration,
};
const candidateFields = {
  ...basis, status: candidates.status, version: candidates.version, createdAt: candidates.createdAt,
  decidedAt: candidates.decidedAt, customerDigest: candidates.customerDigest, outcome: candidates.outcome,
  minQuantity: candidates.minQuantity, maxQuantity: candidates.maxQuantity,
  effectiveFrom: candidates.effectiveFrom, effectiveUntil: candidates.effectiveUntil,
  supersedesVersionId: candidates.supersedesVersionId,
};
type Candidate = Pick<typeof candidates.$inferSelect, keyof typeof candidateFields>;

function audience(ctx: KnowledgeContext) {
  return and(eq(candidates.companyId, ctx.companyId), ctx.role === "owner" ? undefined : and(
    eq(candidates.quoteId, ctx.quoteId), eq(candidates.proposerUserId, ctx.userId),
    eq(candidates.proposerGeneration, ctx.generation),
  ));
}

function pending(ctx: KnowledgeContext, local: boolean, limit: number) {
  // Reviewable proposals precede the owner's own submissions. Oldest first,
  // so continued intake cannot bury work already awaiting review.
  return ctx.tx.select(candidateFields).from(candidates).where(and(
    audience(ctx), eq(candidates.status, "pending"),
    local ? eq(candidates.quoteId, ctx.quoteId) : ne(candidates.quoteId, ctx.quoteId),
  )).orderBy(asc(eq(candidates.proposerUserId, ctx.userId)), asc(candidates.createdAt), asc(candidates.id))
    .limit(limit + 1);
}

function published(ctx: KnowledgeContext, local: boolean, limit: number) {
  return ctx.tx.select({
    ...basis, customerDigest: versions.customerDigest, outcome: versions.outcome,
    minQuantity: versions.minQuantity, maxQuantity: versions.maxQuantity,
    effectiveFrom: versions.effectiveFrom, effectiveUntil: versions.effectiveUntil,
    supersedesVersionId: versions.supersedesVersionId, knownFrom: versions.knownFrom, knownUntil: versions.knownUntil,
  }).from(candidates).innerJoin(versions, and(
    eq(versions.companyId, candidates.companyId), eq(versions.id, candidates.id),
  )).where(and(
    audience(ctx), eq(candidates.status, "approved"), eq(versions.ruleType, "purchase_commitment"),
    local ? eq(candidates.quoteId, ctx.quoteId) : and(ne(candidates.quoteId, ctx.quoteId), isNull(versions.knownUntil)),
  )).orderBy(desc(isNull(versions.knownUntil)), desc(versions.knownFrom), desc(versions.id)).limit(limit + 1);
}

function projectCandidate(ctx: KnowledgeContext, row: Candidate, source: KnowledgeSource): KnowledgeCandidate {
  if (row.version !== 1 && row.version !== 2) throw invisible();
  const mine = row.proposerUserId === ctx.userId;
  return {
    ...projectRule(row, source), mine, status: row.status, version: row.version,
    createdAt: row.createdAt.toISOString(), decidedAt: row.decidedAt?.toISOString() ?? null,
    canReview: row.status === "pending" && !mine && ctx.role === "owner",
    canWithdraw: row.status === "pending" && mine && row.proposerGeneration === ctx.generation,
  };
}

function page<T extends { id: string; supersedesVersionId: string | null }, R>(
  sources: Map<string, KnowledgeSource>, rows: T[], limit: number, project: (row: T, source: KnowledgeSource) => R,
) {
  const items: R[] = [];
  for (const row of rows) {
    const source = sources.get(row.id);
    if (!source) continue;
    if (items.length === limit) return { items, more: true };
    const prior = row.supersedesVersionId;
    items.push(project(prior && !sources.has(prior) ? { ...row, supersedesVersionId: null } : row, source));
  }
  return { items, more: false };
}

export async function board(ctx: KnowledgeContext): Promise<KnowledgeBoard> {
  const signed = await signedSources(ctx);
  const canManage = ctx.role === "owner";
  const local = await pending(ctx, true, localLimit);
  const other = canManage ? await pending(ctx, false, otherLimit) : [];
  const recent = await ctx.tx.select(candidateFields).from(candidates).where(and(
    audience(ctx), eq(candidates.quoteId, ctx.quoteId), ne(candidates.status, "pending"),
  )).orderBy(desc(candidates.decidedAt), desc(candidates.id)).limit(historyLimit + 1);
  const publishedHere = await published(ctx, true, localLimit);
  const publishedElsewhere = canManage ? await published(ctx, false, otherLimit) : [];

  // Cross-quote links, including superseded versions outside this page,
  // inherit the same source checks. Group them into one pass per quote.
  const rows = [...local, ...other, ...recent, ...publishedHere, ...publishedElsewhere];
  const priorIds = new Set(rows.flatMap((row) => row.supersedesVersionId ? [row.supersedesVersionId] : []));
  for (const row of rows) priorIds.delete(row.id);
  const refs = priorIds.size ? await ctx.tx.select(basis).from(candidates).where(and(
    audience(ctx), eq(candidates.status, "approved"), inArray(candidates.id, [...priorIds]),
  )) : [];
  const sources = await visibleSources(ctx, [...rows, ...refs]);
  const proposal = (row: Candidate, source: KnowledgeSource) => projectCandidate(ctx, row, source);
  const version = (row: typeof publishedHere[number], source: KnowledgeSource) => projectVersion(row, source, canManage);
  const here = page(sources, local, localLimit, proposal);
  const elsewhere = page(sources, other, otherLimit, proposal);
  const closed = page(sources, recent, historyLimit, proposal);
  const current = page(sources, publishedHere, localLimit, version);
  const related = page(sources, publishedElsewhere, otherLimit, version);
  const history = canManage ? await decisionHistory(ctx, signed) : { decisions: [], moreDecisions: false };
  return {
    companyId: ctx.companyId, viewerRevision: ctx.viewerRevision, accessExpiresAt: ctx.accessExpiresAt,
    issueId: ctx.issueId, quoteId: ctx.quoteId, quoteVersion: ctx.quoteVersion, canManage,
    lines: signed.map(projectLine),
    candidates: [...here.items, ...elsewhere.items, ...closed.items],
    moreCandidates: here.more || elsewhere.more || closed.more,
    versions: [...current.items, ...related.items], moreVersions: current.more || related.more,
    decisions: history.decisions, moreDecisions: history.moreDecisions,
  };
}
