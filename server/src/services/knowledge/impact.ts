import { and, desc, eq } from "drizzle-orm";
import { knowledgeDecisions as decisions } from "@paperclipai/db";
import type { KnowledgeDecision, KnowledgeResolution } from "@paperclipai/shared";
import { invisible } from "../coordination/context.js";
import { requireOwner } from "./access.js";
import type { KnowledgeContext } from "./context.js";
import { evidenceFor, knowledgeTime, manual, projectResolution, readPoint, type Point } from "./resolve.js";
import { projectSource, signedSources, type SignedSource } from "./sources.js";

const historyLimit = 20;

// A new version with the same conclusion still changes the basis. Never
// change the original manifest or infer an authorization from its replay.
function impact(original: string[], current: KnowledgeResolution): KnowledgeDecision["impact"] {
  if (current.status === "manual") return "manual";
  const ids = new Set(current.versionIds);
  return current.status === "allow" && ids.size === original.length && original.every((id) => ids.has(id))
    ? "unchanged" : "changed";
}

// The optional lines are the board's signedSources from this locked quote.
// Bound history independently of the active graph, which is never paged.
export async function decisionHistory(ctx: KnowledgeContext, signed?: readonly SignedSource[]) {
  requireOwner(ctx);
  const recent = await ctx.tx.select({
    id: decisions.id, quoteId: decisions.quoteId, lineId: decisions.lineId, lineVersion: decisions.lineVersion,
    evidenceVersionDigest: decisions.evidenceVersionDigest, evidenceDigest: decisions.evidenceDigest,
    effectiveAt: decisions.effectiveAt, knownAt: decisions.knownAt, versionIds: decisions.versionIds,
  }).from(decisions).where(and(
    eq(decisions.companyId, ctx.companyId), eq(decisions.quoteId, ctx.quoteId),
  )).orderBy(desc(decisions.knownAt), desc(decisions.id)).limit(historyLimit + 1);
  if (!recent.length) return { decisions: [], moreDecisions: false };
  const page = recent.slice(0, historyLimit);
  const lines = new Map((signed ?? await signedSources(ctx)).map((line) => [line.lineId, line]));
  const knownAt = await knowledgeTime(ctx);
  const points: Point[] = [];
  for (const row of page) {
    const source = lines.get(row.lineId);
    if (!source || row.quoteId !== ctx.quoteId || row.lineVersion !== source.lineVersion ||
        row.evidenceVersionDigest !== source.evidenceVersionDigest || row.evidenceDigest !== source.evidenceDigest ||
        !row.versionIds.length || row.knownAt.toISOString() > knownAt) throw invisible();
    points.push(await readPoint(ctx, source, { effectiveAt: row.effectiveAt.toISOString(), knownAt }));
  }
  const evidence = await evidenceFor(ctx, points, page.flatMap((row) => row.versionIds));
  const history = page.map((row, i): KnowledgeDecision => {
    const visible = row.versionIds.every((id) => evidence.has(id));
    const reassessment = visible ? projectResolution(points[i], evidence) : manual(points[i].at);
    return {
      id: row.id, source: projectSource(row), versionIds: visible ? row.versionIds : [],
      effectiveAt: row.effectiveAt.toISOString(), knownAt: row.knownAt.toISOString(),
      reassessment, impact: impact(row.versionIds, reassessment),
    };
  });
  return { decisions: history, moreDecisions: recent.length > historyLimit };
}
