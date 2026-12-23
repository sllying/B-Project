import { and, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { knowledgeCandidates as candidates, knowledgeVersions as versions } from "@paperclipai/db";
import type { KnowledgeResolution, KnowledgeSource } from "@paperclipai/shared";
import { conflict } from "../../errors.js";
import { invisible } from "../coordination/context.js";
import { requireOwner } from "./access.js";
import { projectVersion, ruleLimit, type KnowledgeContext } from "./context.js";
import {
  intersectKnowledgeScopes, KNOWLEDGE_RULE_LIMITS, normalizeKnowledgeScope, resolveKnowledgeRules,
  type KnowledgeRuleQuery, type KnowledgeRuleScope, type KnowledgeRuleVersion,
} from "./scope.js";
import { visibleSources, type SignedSource } from "./sources.js";
import { activeAt, type KnowledgeAsOf } from "./timeline.js";

type Version = typeof versions.$inferSelect;
type Reader = Pick<KnowledgeContext, "companyId" | "tx">;
const ruleType = "purchase_commitment";
const domain = "procurement";
const maxQuantity = 2147483647;

function invalid(): never {
  throw conflict("无法核实采购规则，请转人工核对");
}

// Called under knowledge.lock_company. Do not mix the host's clock or a
// transaction start timestamp (possibly before a lock wait) into a replay.
export async function knowledgeTime({ tx, companyId }: Reader) {
  const [row] = await tx.execute<{ ms: string }>(sql`
    select extract(epoch from knowledge.current_time(${companyId}::uuid)) * 1000 as ms
  `);
  if (row?.ms == null || !Number.isSafeInteger(Number(row.ms))) invalid();
  return new Date(Number(row.ms)).toISOString();
}

// Never join candidates here. An RLS-hidden origin must not remove a rule
// (or a replacement edge) from the graph before the engine sees it.
export async function activeVersions(ctx: KnowledgeContext, at: KnowledgeAsOf) {
  requireOwner(ctx);
  const { tx, companyId } = ctx;
  const effective = new Date(at.effectiveAt);
  const known = new Date(at.knownAt);
  const rows = await tx.select().from(versions).where(and(
    eq(versions.companyId, companyId), eq(versions.ruleType, ruleType),
    lte(versions.effectiveFrom, effective), or(isNull(versions.effectiveUntil), gt(versions.effectiveUntil, effective)),
    lte(versions.knownFrom, known), or(isNull(versions.knownUntil), gt(versions.knownUntil, known)),
  )).limit(KNOWLEDGE_RULE_LIMITS.versions + 1);
  if (rows.length > KNOWLEDGE_RULE_LIMITS.versions) throw ruleLimit();
  return rows;
}

function purchaseScope(product: string, unit: string, customer: string | null, min: number, max: number) {
  if (!product || !unit || min < 1 || max > maxQuantity ||
      (customer !== null && !/^[0-9a-f]{64}$/.test(customer))) invalid();
  return normalizeKnowledgeScope({
    domain, product, unit, customer, region: null, minQuantity: min, maxQuantity: max,
  });
}

export function toRuleVersion(row: Version): KnowledgeRuleVersion {
  if (row.ruleType !== ruleType || row.domain !== domain || row.authority !== 2 ||
      (row.outcome !== "allow" && row.outcome !== "hold")) invalid();
  return {
    companyId: row.companyId, ruleType, versionId: row.id, authority: row.authority,
    scope: purchaseScope(row.product, row.unit, row.customerDigest, row.minQuantity, row.maxQuantity),
    conclusion: { outcome: row.outcome }, supersedesVersionId: row.supersedesVersionId,
    effectiveFrom: row.effectiveFrom.toISOString(), effectiveUntil: row.effectiveUntil?.toISOString() ?? null,
    knownFrom: row.knownFrom.toISOString(), knownUntil: row.knownUntil?.toISOString() ?? null,
  };
}

// For this exact customer, SKU and unit all purchase rules have the same
// authority. Only changes to the locally unreplaced peers need a new probe.
// Collect every direct edge first: a retired B can still mask A in A <- B <- C.
function conflictCuts(rules: KnowledgeRuleVersion[], scope: KnowledgeRuleScope) {
  const hits = new Map<string, KnowledgeRuleScope>();
  const masks = new Map<string, KnowledgeRuleScope[]>();
  for (const rule of rules) {
    const hit = intersectKnowledgeScopes(scope, rule.scope);
    if (!hit) continue;
    hits.set(rule.versionId, hit);
    if (rule.supersedesVersionId) {
      const group = masks.get(rule.supersedesVersionId) ?? [];
      group.push(hit);
      masks.set(rule.supersedesVersionId, group);
    }
  }

  const changes = new Map<number, number>();
  const stops = new Set<number>();
  function add(hit: KnowledgeRuleScope, start: number, end: number) {
    if (start > end) return;
    // Keep even zero net changes: one version can replace another at a cut.
    changes.set(start, (changes.get(start) ?? 0) + 1);
    changes.set(end + 1, (changes.get(end + 1) ?? 0) - 1);
    // Every unreplaced peer is a winner or contains a winner's original
    // scope. A peer missing any part of their common interval cannot be
    // either, so its unmasked span necessarily changes this winner set.
    if (hit.minQuantity > scope.minQuantity || hit.maxQuantity < scope.maxQuantity) {
      stops.add(start);
      stops.add(end + 1);
    }
  }
  for (const [id, hit] of hits) {
    let start = hit.minQuantity;
    for (const mask of masks.get(id)?.sort((a, b) => a.minQuantity - b.minQuantity) ?? []) {
      if (mask.minQuantity > hit.maxQuantity) break;
      add(hit, start, mask.minQuantity - 1);
      start = Math.max(start, mask.maxQuantity + 1);
    }
    add(hit, start, hit.maxQuantity);
  }
  const cuts = [...changes.keys()].sort((a, b) => a - b);
  let peers = 0;
  const segments = cuts.slice(0, -1).map((minQuantity, index) => {
    peers += changes.get(minQuantity)!;
    return { minQuantity, maxQuantity: cuts[index + 1] - 1, peers };
  });
  return { segments, stops, inputs: [...hits.keys()].sort() };
}

// The point has already been resolved against the complete active graph.
// Extend only through adjacent segments with the exact same conflict.
function conflictBand(
  rules: KnowledgeRuleVersion[], query: KnowledgeRuleQuery, winners: Version[],
) {
  const scope = {
    ...query.scope,
    minQuantity: Math.max(...winners.map((row) => row.minQuantity)),
    maxQuantity: Math.min(...winners.map((row) => row.maxQuantity)),
  };
  const { segments, stops, inputs } = conflictCuts(rules, scope);
  const quantity = query.scope.minQuantity;
  let left = segments.findIndex((s) => s.minQuantity <= quantity && quantity <= s.maxQuantity);
  if (left < 0) invalid();
  let right = left;

  // Share one work limit across the original point and both walks. For
  // purchase rules each row costs at most 15 (input + {outcome:"allow"}).
  // Allow another 6 per row for the scan and five partition nodes, and
  // at most 19 answer characters per unreplaced peer, plus the peer square.
  let remaining = KNOWLEDGE_RULE_LIMITS.work;
  function charge(index: number) {
    const { peers } = segments[index];
    remaining -= 21 * rules.length + 19 * peers + peers ** 2;
    if (remaining < 0) throw ruleLimit();
  }
  charge(left);
  function same(index: number) {
    charge(index);
    const { minQuantity } = segments[index];
    const point = { ...query.scope, minQuantity, maxQuantity: minQuantity };
    const cells = resolveKnowledgeRules(rules, { ...query, scope: point });
    if (cells.length !== 1) invalid();
    const [cell] = cells;
    return cell.status === "conflict" && cell.versionIds.length === winners.length &&
      winners.every((row, i) => row.id === cell.versionIds[i]);
  }
  while (left > 0 && !stops.has(segments[left].minQuantity) && same(left - 1)) left--;
  while (right + 1 < segments.length && !stops.has(segments[right + 1].minQuantity) && same(right + 1)) right++;
  return {
    inputs,
    band: { minQuantity: segments[left].minQuantity, maxQuantity: segments[right].maxQuantity },
  };
}

// Internal result. Never spread it into a response. Bind the preview to all
// applicable immutable inputs, including locally shadowed predecessors.
export function resolvePoint(
  companyId: string, rows: Version[], source: SignedSource, at: KnowledgeAsOf,
) {
  if (rows.length > KNOWLEDGE_RULE_LIMITS.versions) throw ruleLimit();
  try {
    if (!source.customer) invalid();
    const scope = purchaseScope(source.product, source.unit, source.customer, source.quantity, source.quantity);
    const query = { companyId, ruleType, ...at, scope };
    const rules = rows.map(toRuleVersion);
    const active = activeAt(at);
    if (!rules.every(active)) invalid();
    const cells = resolveKnowledgeRules(rules, query);
    if (cells.length > 1) invalid();
    const cell = cells[0];
    const byId = new Map(rows.map((row) => [row.id, row]));
    const winners = cell?.versionIds.map((id) => byId.get(id) ?? invalid()) ?? [];
    const partition = cell?.status === "conflict" ? conflictBand(rules, query, winners) : null;
    const status: KnowledgeResolution["status"] = partition ? "conflict" : winners[0]?.outcome ?? "none";
    // The edges of a conflict card can reveal a neighbouring exception.
    // Require visibility of its partition inputs as well as the exact hits.
    const inputs = partition?.inputs ?? rules.filter((rule) => intersectKnowledgeScopes(scope, rule.scope))
      .map((rule) => rule.versionId).sort();
    if (inputs.length && !winners.length) invalid();
    return { at, winners, status, conflict: partition?.band ?? null, inputs };
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    if (error.message.includes("limit exceeded")) throw ruleLimit();
    invalid();
  }
}

export type Point = ReturnType<typeof resolvePoint>;

export async function readPoint(ctx: KnowledgeContext, source: SignedSource, at: KnowledgeAsOf) {
  if (source.quoteId !== ctx.quoteId) throw invisible();
  return resolvePoint(ctx.companyId, await activeVersions(ctx, at), source, at);
}

// One projection pass also covers the original decision IDs on a history
// page. A version can be withdrawn now but still explain a past decision.
export async function evidenceFor(
  ctx: KnowledgeContext, points: Point[], originalIds: string[] = [],
): Promise<Map<string, KnowledgeSource>> {
  const ids = new Set(originalIds);
  for (const point of points) {
    for (const id of point.inputs) ids.add(id);
    if (point.conflict) {
      for (const row of point.winners) if (row.supersedesVersionId) ids.add(row.supersedesVersionId);
    }
  }
  if (!ids.size) return new Map();
  const rows = await ctx.tx.select({
    companyId: candidates.companyId, id: candidates.id, quoteId: candidates.quoteId,
    lineId: candidates.lineId, lineVersion: candidates.lineVersion,
    evidenceVersionDigest: candidates.evidenceVersionDigest, evidenceDigest: candidates.evidenceDigest,
    proposerUserId: candidates.proposerUserId, proposerGeneration: candidates.proposerGeneration,
  }).from(candidates).where(and(
    eq(candidates.companyId, ctx.companyId), eq(candidates.status, "approved"), inArray(candidates.id, [...ids]),
  ));
  return visibleSources(ctx, rows);
}

export function manual(at: KnowledgeAsOf): KnowledgeResolution {
  return { ...at, status: "manual", versionIds: [], conflict: null };
}

export function projectResolution(
  point: Point, evidence: ReadonlyMap<string, KnowledgeSource>,
): KnowledgeResolution {
  const { at, status, winners } = point;
  if (point.inputs.some((id) => !evidence.has(id))) return manual(at);
  return {
    ...at, status, versionIds: winners.map((row) => row.id),
    conflict: point.conflict && {
      ...point.conflict,
      versions: winners.map((row) => projectVersion({
        ...row, supersedesVersionId: row.supersedesVersionId && evidence.has(row.supersedesVersionId)
          ? row.supersedesVersionId : null,
      }, evidence.get(row.id)!, row.knownUntil === null)),
    },
  };
}
