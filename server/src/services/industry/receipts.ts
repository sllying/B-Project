import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { industryBatches as batches, industryReceipts as receipts } from "@paperclipai/db";
import type { IndustryCommand, IndustryReceipt } from "@paperclipai/shared";
import { invisible, type CoordinationContext } from "../coordination/context.js";
import { replayTarget } from "../coordination/receipts.js";
import { batchScope, requireAction } from "./access.js";
import type { BatchContext, IndustryContext } from "./context.js";

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

type Request = { idempotencyKey: string; requestHash: string };

// The key namespace spans actions and quotes. Business uniqueness is enforced
// separately by the document ledgers. Never store raw keys or command bodies.
export async function lockRequest(ctx: CoordinationContext, key: string, command: IndustryCommand): Promise<Request> {
  const idempotencyKey = digest(["industry", ctx.companyId, ctx.userId, key]);
  await ctx.tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${idempotencyKey}, 0))`);
  return { idempotencyKey, requestHash: digest(["industry.v1", command]) };
}

// Authorize the requested operation on the current object before probing the
// receipt. An identical retry may have an old expectedVersion and still succeed.
export async function authorizedReplay(
  ctx: IndustryContext | BatchContext, command: IndustryCommand, request: Request,
): Promise<IndustryReceipt | null> {
  requireAction(ctx, command.action);
  const { companyId, userId, tx } = ctx;
  const [row] = await tx.select().from(receipts).where(and(
    eq(receipts.companyId, companyId), eq(receipts.actorUserId, userId),
    eq(receipts.idempotencyKey, request.idempotencyKey),
  ));
  if (!row) {
    // RLS may hide a receipt after revocation. A hidden key is still spent.
    const [existing] = await tx.execute<{ taken: boolean }>(sql`
      select industry.receipt_taken(${companyId}::uuid, ${request.idempotencyKey}::text) as taken
    `);
    if (existing?.taken !== false) throw invisible();
    return null;
  }
  const replay = replayTarget({
    id: row.id, membershipGeneration: row.actorGeneration, requestHash: row.requestHash,
    targetId: row.batchId, version: row.batchVersion,
  }, ctx.generation, request.requestHash);
  if (row.action !== command.action || row.quoteId !== ctx.quoteId) throw invisible();
  if (command.action === "confirm") {
    // The original command had no batch id. Resolve the saved target again.
    const [batch] = await tx.select({ id: batches.id }).from(batches)
      .where(batchScope(ctx, row.batchId)).for("share");
    if (!batch) throw invisible();
  } else if (!("batch" in ctx) || ctx.batch.id !== replay.targetId) {
    throw invisible();
  }
  return { id: row.id, batchId: replay.targetId, version: replay.version, replayed: true };
}

// The append-only private audit commits last, in the mutation transaction.
// General company activity would disclose these events to plugins and feeds.
export async function recordReceipt(
  ctx: IndustryContext, request: Request, action: typeof receipts.$inferInsert.action,
  batchId: string, version: number,
): Promise<IndustryReceipt> {
  const [receipt] = await ctx.tx.insert(receipts).values({
    ...request, companyId: ctx.companyId, quoteId: ctx.quoteId, actorUserId: ctx.userId,
    actorGeneration: ctx.generation, action, batchId, batchVersion: version, createdAt: sql`clock_timestamp()`,
  }).returning({ id: receipts.id });
  if (!receipt) throw invisible();
  return { id: receipt.id, batchId, version, replayed: false };
}
