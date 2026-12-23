import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { executionReceipts as receipts } from "@paperclipai/db";
import { executionReceiptSchema, type ExecutionCommand, type ExecutionReceipt } from "@paperclipai/shared";
import { assertVersion, invisible, type CommandResult, type CoordinationContext } from "../coordination/context.js";
import { planDigest } from "../coordination/plan-rules.js";
import { replayTarget } from "../coordination/receipts.js";
import { executionAccess } from "./access.js";
import { assertExecutionBudgetReplay } from "./budget.js";
import type { ExecutionRequest } from "./context.js";

type Prepared = CommandResult & { afterCommit?: () => Promise<void> };
type Admission = ExecutionReceipt & { replayed: boolean; afterCommit?: () => Promise<void> };

export function requestIdentity(ctx: Pick<CoordinationContext, "companyId" | "userId">, request: ExecutionRequest) {
  return {
    idempotencyKey: planDigest(["execution", ctx.companyId, ctx.userId, request.key]),
    requestHash: planDigest(["execution.v1", request.command]),
  };
}

async function authorize(ctx: CoordinationContext, command: ExecutionCommand, write: boolean) {
  if (command.action === "setBudget") {
    if (ctx.role !== "owner") throw invisible();
    return null;
  }
  return executionAccess(ctx, command.issueId, write, command.action);
}

// Check current access before acknowledging even the id. Old expected versions
// are valid on replay, but a change of actor generation invalidates the grant.
async function existing(ctx: CoordinationContext, command: ExecutionCommand, identity: ReturnType<typeof requestIdentity>) {
  const { tx, companyId, userId } = ctx;
  const { idempotencyKey, requestHash } = identity;
  const [row] = await tx.select().from(receipts).where(and(
    eq(receipts.companyId, companyId), eq(receipts.actorUserId, userId),
    eq(receipts.idempotencyKey, idempotencyKey),
  ));
  if (!row) return null;
  const { targetId } = replayTarget(row, ctx.generation, requestHash);
  if (row.action !== command.action) throw invisible();
  if (command.action === "setBudget") {
    if (row.issueId !== null) throw invisible();
    await assertExecutionBudgetReplay(ctx, targetId);
  } else {
    // The effect can be hidden by a newer P2 version. A still-authorized
    // caller may confirm their own request id, never read an old effect.
    if (row.issueId !== command.issueId || ("effectId" in command && targetId !== command.effectId)) throw invisible();
  }
  return executionReceiptSchema.parse({ id: row.id });
}

// Deliberately separate from admission. A missing row can mean the first
// transaction is still in flight. Never create an effect to answer a lookup.
export async function lookupReceipt(ctx: CoordinationContext, request: ExecutionRequest): Promise<ExecutionReceipt> {
  await authorize(ctx, request.command, false);
  const receipt = await existing(ctx, request.command, requestIdentity(ctx, request));
  if (!receipt) throw invisible();
  return receipt;
}

export async function acceptOnce(
  ctx: CoordinationContext, request: ExecutionRequest, prepare: (id: string) => Promise<Prepared>,
): Promise<Admission> {
  const { tx, companyId, userId: actorUserId, generation: membershipGeneration } = ctx;
  const { command } = request;
  const identity = requestIdentity(ctx, request);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${identity.idempotencyKey}, 0))`);
  const access = await authorize(ctx, command, true);
  const previous = await existing(ctx, command, identity);
  if (previous) return { ...previous, replayed: true };
  if (access) assertVersion(access.card.version, command.expectedVersion);

  const id = randomUUID();
  const { targetId, version, afterCommit } = await prepare(id);
  if (("effectId" in command && targetId !== command.effectId) ||
      (command.action === "execute") !== Boolean(afterCommit)) throw invisible();
  // Deferred FKs bind the effect/budget and this append-only private audit
  // atomically. General activity would publish the operation to other users.
  const [inserted] = await tx.insert(receipts).values({
    id, ...identity, companyId, actorUserId, membershipGeneration, action: command.action,
    targetId, version, issueId: command.action === "setBudget" ? null : command.issueId,
    createdAt: sql`clock_timestamp()`,
  }).returning({ id: receipts.id });
  if (inserted?.id !== id) throw invisible();
  return { id, replayed: false, afterCommit };
}
