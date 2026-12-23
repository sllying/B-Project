import { and, eq, sql } from "drizzle-orm";
import { assistantHandoffReceipts as receipts } from "@paperclipai/db";
import type { AssistantHandoffCommand, AssistantHandoffWriteResult } from "@paperclipai/shared";
import { invisible, type CoordinationContext } from "../coordination/context.js";
import { planDigest } from "../coordination/plan-rules.js";
import { replayTarget } from "../coordination/receipts.js";
import type { HandoffSession } from "./access.js";
import { handoffBoard } from "./board.js";
import { applyCommand } from "./commands.js";
import { originalPackage } from "./review.js";

export type Operation = { command: AssistantHandoffCommand; key: string };
type Receipt = AssistantHandoffWriteResult["receipt"];

export function requestIdentity(ctx: Pick<CoordinationContext, "companyId" | "userId">, { command, key }: Operation) {
  // Keep the key spent even after logout. Neither the key nor the raw
  // import is persisted in the receipt. String content remains byte-exact.
  return {
    idempotencyKey: planDigest(["assistant-handoffs", ctx.companyId, ctx.userId, key]),
    requestHash: planDigest(["assistant-handoffs.v1", command]),
  };
}

async function existing(
  ctx: CoordinationContext, session: HandoffSession, operation: Operation, identity = requestIdentity(ctx, operation),
) {
  const [row] = await ctx.tx.select().from(receipts).where(and(
    eq(receipts.companyId, ctx.companyId), eq(receipts.actorUserId, ctx.userId),
    eq(receipts.sessionId, session.sessionId), eq(receipts.membershipGeneration, ctx.generation),
    eq(receipts.idempotencyKey, identity.idempotencyKey),
  ));
  if (!row) return null;
  const { command } = operation;
  const { targetId, version } = replayTarget(row, ctx.generation, identity.requestHash);
  if (row.action !== command.action || (command.action === "issue"
    ? version !== 1 : targetId !== command.handoffId || version !== command.handoffVersion + 1)) throw invisible();
  return row;
}

export async function acceptOnce(ctx: CoordinationContext, session: HandoffSession, operation: Operation): Promise<Receipt> {
  const { companyId, userId: actorUserId, generation: membershipGeneration, tx } = ctx;
  const identity = requestIdentity(ctx, operation);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${identity.idempotencyKey}, 0))`);
  const previous = await existing(ctx, session, operation, identity);
  if (previous) return { id: previous.id, replayed: true };
  const effect = await applyCommand(ctx, session, operation.command);
  // This private append-only audit commits with the transition. A public
  // activity, file or work product would expose the employee's interaction.
  const [receipt] = await tx.insert(receipts).values({
    ...identity, ...effect, companyId, actorUserId, sessionId: session.sessionId, membershipGeneration,
    action: operation.command.action,
  }).returning({ id: receipts.id });
  if (!receipt) throw invisible();
  return { id: receipt.id, replayed: false };
}

// The read-only path never admits a missing request. Always project afresh,
// including after a lost response and on a same-key POST /commands.
export async function lookupReceipt(
  ctx: CoordinationContext, session: HandoffSession, operation: Operation, admission?: Receipt,
): Promise<AssistantHandoffWriteResult> {
  const row = await existing(ctx, session, operation);
  if (admission && admission.id !== row?.id) throw new Error("Committed handoff receipt unavailable");
  if (!row) throw invisible();
  const { command } = operation;
  // Revocation has a private session-bound receipt even if the withdrawn
  // item has already fallen off the other-session/owner list.
  const focus = command.action === "revoke" ? undefined : {
    id: row.targetId, issueId: command.issueId, cardVersion: command.expectedVersion,
  };
  const { board, target } = await handoffBoard(ctx, session, focus);
  let pack = null;
  if (command.action === "issue" && target?.status === "pending") {
    if (target.version !== row.version || planDigest(target.selection) !== planDigest(command.selection)) throw invisible();
    pack = originalPackage(target);
    if (!pack) throw invisible();
  }
  return { board, receipt: admission ?? { id: row.id, replayed: true }, package: pack };
}
