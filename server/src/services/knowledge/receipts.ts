import { and, eq, sql } from "drizzle-orm";
import {
  knowledgeCandidates as candidates, knowledgeDecisions as decisions, knowledgeReceipts as receipts,
} from "@paperclipai/db";
import type { KnowledgeCommand, KnowledgeReceipt } from "@paperclipai/shared";
import { invisible, type CommandResult, type CoordinationContext } from "../coordination/context.js";
import { planDigest } from "../coordination/plan-rules.js";
import { replayTarget } from "../coordination/receipts.js";
import { requireOwner } from "./access.js";
import type { KnowledgeContext } from "./context.js";
import { signedSource } from "./sources.js";

type Request = { idempotencyKey: string; requestHash: string };

export async function lockRequest(
  ctx: CoordinationContext, key: string, command: KnowledgeCommand,
): Promise<Request> {
  // A new quote, action, membership or session must not free a spent key.
  // The request itself is bound to the exact P2 viewer and validated command.
  const idempotencyKey = planDigest(["knowledge", ctx.companyId, ctx.userId, key]);
  await ctx.tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${idempotencyKey}, 0))`);
  return { idempotencyKey, requestHash: planDigest(["knowledge.v1", ctx.viewerRevision, command]) };
}

function checkTarget(command: KnowledgeCommand, effect: CommandResult) {
  const { targetId, version } = effect;
  if (command.action === "propose" || command.action === "confirm") {
    if (version !== 1) throw invisible();
  } else if (targetId !== ("candidateId" in command ? command.candidateId : command.versionId) ||
      version !== command.expectedVersion + 1) {
    throw invisible();
  }
}

// Re-read the live, visible target and its signed line. A historical receipt
// only acknowledges that transition, even if a proposal was later decided or
// a version revoked. It never renews an allow or reruns a governance command.
async function verifyTarget(ctx: KnowledgeContext, command: KnowledgeCommand, targetId: string) {
  const { companyId, quoteId, userId, generation, tx } = ctx;
  const [basis] = command.action === "confirm"
    ? await tx.select({
      lineId: decisions.lineId, lineVersion: decisions.lineVersion,
      evidenceVersionDigest: decisions.evidenceVersionDigest, evidenceDigest: decisions.evidenceDigest,
    }).from(decisions).where(and(
      eq(decisions.companyId, companyId), eq(decisions.quoteId, quoteId), eq(decisions.id, targetId),
      eq(decisions.actorUserId, userId), eq(decisions.actorGeneration, generation),
      eq(decisions.previewDigest, command.previewDigest),
    ))
    : await tx.select({
      lineId: candidates.lineId, lineVersion: candidates.lineVersion,
      evidenceVersionDigest: candidates.evidenceVersionDigest, evidenceDigest: candidates.evidenceDigest,
    }).from(candidates).where(and(
      eq(candidates.companyId, companyId), eq(candidates.quoteId, quoteId), eq(candidates.id, targetId),
      command.action === "propose" || command.action === "withdraw"
        ? and(eq(candidates.proposerUserId, userId), eq(candidates.proposerGeneration, generation))
        : undefined,
    ));
  if (!basis || ("lineId" in command &&
      (command.lineId !== basis.lineId || command.lineVersion !== basis.lineVersion))) throw invisible();
  const current = await signedSource(ctx, basis.lineId, basis.lineVersion);
  if (current.evidenceDigest !== basis.evidenceDigest ||
      current.evidenceVersionDigest !== basis.evidenceVersionDigest) throw invisible();
}

export async function authorizedReplay(
  ctx: KnowledgeContext, request: Request, command: KnowledgeCommand,
): Promise<KnowledgeReceipt | null> {
  // openQuote has rechecked live Issue participation and finalize. RLS
  // additionally pins the original Better Auth session via session_digest.
  if (command.action !== "propose" && command.action !== "withdraw") requireOwner(ctx);
  const [row] = await ctx.tx.select({
    id: receipts.id, quoteId: receipts.quoteId, action: receipts.action, requestHash: receipts.requestHash,
    membershipGeneration: receipts.actorGeneration, targetId: receipts.targetId, version: receipts.version,
  }).from(receipts).where(and(
    eq(receipts.companyId, ctx.companyId), eq(receipts.actorUserId, ctx.userId),
    eq(receipts.actorGeneration, ctx.generation), eq(receipts.idempotencyKey, request.idempotencyKey),
  ));
  if (!row) {
    // Includes receipts hidden by revocation, session change or re-enrolment.
    const [existing] = await ctx.tx.execute<{ taken: boolean }>(sql`
      select knowledge.receipt_taken(${ctx.companyId}::uuid, ${request.idempotencyKey}::text) as taken
    `);
    if (existing?.taken !== false) throw invisible();
    return null;
  }
  const effect = replayTarget(row, ctx.generation, request.requestHash);
  if (row.action !== command.action || row.quoteId !== ctx.quoteId) throw invisible();
  checkTarget(command, effect);
  await verifyTarget(ctx, command, effect.targetId);
  return { id: row.id, ...effect, replayed: true };
}

// The private append-only audit is the last insert in the same transaction.
// No general activity, notification or plugin event may carry these facts.
export async function recordReceipt(
  ctx: KnowledgeContext, request: Request, command: KnowledgeCommand, effect: CommandResult,
): Promise<KnowledgeReceipt> {
  checkTarget(command, effect);
  const { targetId, version } = effect;
  const [row] = await ctx.tx.insert(receipts).values({
    ...request, companyId: ctx.companyId, quoteId: ctx.quoteId, actorUserId: ctx.userId,
    actorGeneration: ctx.generation, action: command.action, targetId, version,
  }).returning({ id: receipts.id });
  if (!row) throw invisible();
  return { id: row.id, targetId, version, replayed: false };
}
