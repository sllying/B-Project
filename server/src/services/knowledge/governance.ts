import { and, asc, eq, gt, isNull, lt, or, sql } from "drizzle-orm";
import { knowledgeCandidates as candidates, knowledgeVersions as versions } from "@paperclipai/db";
import type { KnowledgeCommand } from "@paperclipai/shared";
import { conflict } from "../../errors.js";
import { assertVersion, invisible, type CommandResult } from "../coordination/context.js";
import { requireOwner, requireProposer } from "./access.js";
import { ruleLimit, type KnowledgeContext } from "./context.js";
import { proposalValues, proposedRule, reviewStatus, verifyBasis, type Candidate } from "./proposals.js";
import { toRuleVersion } from "./resolve.js";
import { signedSource, visibleSources } from "./sources.js";
import { checkReplacement, replayPublication } from "./versions.js";

type GovernanceCommand = Exclude<KnowledgeCommand, { action: "confirm" }>;

function candidateScope(ctx: KnowledgeContext, id: string) {
  return and(eq(candidates.companyId, ctx.companyId), eq(candidates.quoteId, ctx.quoteId), eq(candidates.id, id));
}

// An UPDATE can also miss when a source ACL changes after the first read.
// Only report a conflict if candidate_read still permits this source.
async function updateConflict(ctx: KnowledgeContext, id: string, message: string): Promise<never> {
  const [visible] = await ctx.tx.select({ version: candidates.version }).from(candidates).where(candidateScope(ctx, id));
  if (!visible) throw invisible();
  throw conflict(message);
}

function openVersions(ctx: KnowledgeContext) {
  return and(eq(versions.companyId, ctx.companyId), eq(versions.ruleType, "purchase_commitment"), isNull(versions.knownUntil));
}

// A reference confers precedence only if both the proposer and the reviewer
// can actually see the target at their respective steps. Never use this
// visibility-filtered query for computing the active graph.
async function verifyReplacement(ctx: KnowledgeContext, next: ReturnType<typeof proposedRule>) {
  const id = next.supersedesVersionId;
  if (!id) return;
  const [target] = await ctx.tx.select({
    companyId: candidates.companyId, id: candidates.id, quoteId: candidates.quoteId,
    lineId: candidates.lineId, lineVersion: candidates.lineVersion,
    evidenceVersionDigest: candidates.evidenceVersionDigest, evidenceDigest: candidates.evidenceDigest,
    proposerUserId: candidates.proposerUserId, proposerGeneration: candidates.proposerGeneration,
    version: versions,
  }).from(candidates)
    .innerJoin(versions, and(eq(versions.companyId, candidates.companyId), eq(versions.id, candidates.id)))
    .where(and(eq(candidates.companyId, ctx.companyId), eq(candidates.id, id),
      eq(candidates.status, "approved"), openVersions(ctx)));
  if (!target || !(await visibleSources(ctx, [target])).has(id)) throw invisible();
  checkReplacement(next, toRuleVersion(target.version));
}

async function preflight(ctx: KnowledgeContext, candidate: Candidate) {
  await requireProposer(ctx, candidate.proposerUserId, candidate.proposerGeneration);
  verifyBasis(candidate, await signedSource(ctx, candidate.lineId, candidate.lineVersion));
  const next = { ...proposedRule(candidate, await ctx.now()), versionId: candidate.id };
  await verifyReplacement(ctx, next);

  // The company lock fixes the current recognition interval throughout
  // replay. Filter only by company, type and time (including future starts
  // and retroactive corrections), never by SKU, quantity or source ACL.
  await replayPublication(next, async (from, limit) => {
    const rows = await ctx.tx.select().from(versions).where(and(
      openVersions(ctx),
      or(isNull(versions.effectiveUntil), gt(versions.effectiveUntil, new Date(from))),
      candidate.effectiveUntil === null ? undefined : lt(versions.effectiveFrom, candidate.effectiveUntil),
    )).orderBy(asc(versions.effectiveFrom), asc(versions.id)).limit(limit);
    return rows.map(toRuleVersion);
  });
}

// withCoordination, the request and company locks, the Issue and finalized
// quote locks and the actor's current finalize check belong to the caller.
// Native approval payloads and Issue links have a broader audience. Keep
// this guarded pending -> terminal transition and its receipt private.
async function apply(ctx: KnowledgeContext, command: GovernanceCommand): Promise<CommandResult> {
  if (ctx.role === "viewer" || ctx.quoteId !== command.quoteId) throw invisible();
  if (command.action === "propose") {
    const source = await signedSource(ctx, command.lineId, command.lineVersion);
    const values = proposalValues(ctx, command, source);
    await verifyReplacement(ctx, proposedRule(values, await ctx.now()));
    const [saved] = await ctx.tx.insert(candidates).values(values)
      .returning({ targetId: candidates.id, version: candidates.version });
    if (!saved || saved.version !== 1) throw invisible();
    return saved;
  }

  if (command.action !== "withdraw") requireOwner(ctx);
  if (command.action === "revoke") {
    // An approved candidate is immutable. It needs only SELECT, never the
    // UPDATE policy for pending candidates. The version update takes its lock.
    const [candidate] = await ctx.tx.select({ version: candidates.version }).from(candidates).where(and(
      candidateScope(ctx, command.versionId), eq(candidates.status, "approved"),
    ));
    if (!candidate) throw invisible();
    assertVersion(candidate.version, command.expectedVersion);
    // The trigger stamps the closing instant and revoker. Preserve the
    // approval, predecessors, business window and all prior decisions.
    const [closed] = await ctx.tx.update(versions).set({ knownUntil: sql`clock_timestamp()` })
      .where(and(openVersions(ctx), eq(versions.id, command.versionId))).returning({ targetId: versions.id });
    if (!closed) return updateConflict(ctx, command.versionId, "规则状态已变化，请刷新后重试");
    return { targetId: closed.targetId, version: 3 };
  }

  const scope = candidateScope(ctx, command.candidateId);
  // A locking read also applies candidate_decide, hiding terminal rows.
  // Under the company lock, read with candidate_read so reviewStatus can
  // authorize the action before checking its version. The conditional UPDATE
  // below locks the pending row and rechecks its version and write policy.
  const [candidate] = await ctx.tx.select().from(candidates).where(scope);
  if (!candidate) throw invisible();
  const status = reviewStatus(ctx, command, candidate);
  if (status === "approved") await preflight(ctx, candidate);
  // Only status is writable. The DB owns the actor, generation, timestamp,
  // version increment and the atomic publication of an approved candidate.
  const [saved] = await ctx.tx.update(candidates).set({ status })
    .where(and(scope, eq(candidates.status, "pending"), eq(candidates.version, command.expectedVersion)))
    .returning({ targetId: candidates.id, version: candidates.version });
  if (!saved || saved.version !== 2) return updateConflict(ctx, command.candidateId, "提案状态已变化，请刷新后重试");
  return saved;
}

export async function govern(ctx: KnowledgeContext, command: GovernanceCommand): Promise<CommandResult> {
  try {
    return await apply(ctx, command);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    if (error.message.includes("limit exceeded")) throw ruleLimit();
    throw conflict("无法核实规则范围或生效时间，请重新核对");
  }
}
