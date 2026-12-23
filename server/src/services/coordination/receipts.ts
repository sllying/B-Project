import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { coordinationReceipts } from "@paperclipai/db";
import type { CoordinationCommand, CoordinationWriteResult } from "@paperclipai/shared";
import { conflict } from "../../errors.js";
import { invisible, type CommandResult, type CoordinationContext } from "./context.js";

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

type Receipt = Pick<typeof coordinationReceipts.$inferSelect,
  "id" | "membershipGeneration" | "requestHash" | "targetId" | "version">;

// The shared strict command schema normalizes whitespace and object key order.
// Array order is part of the approval scope, as are all expected versions.
export function requestHash(command: CoordinationCommand) {
  return digest(["coordination.v1", command]);
}

export function replayTarget(row: Receipt, generation: string, hash: string): CommandResult {
  if (row.membershipGeneration !== generation) throw invisible();
  if (row.requestHash !== hash) throw conflict("同一操作编号已用于其他请求，请刷新核对");
  return { targetId: row.targetId, version: row.version };
}

export async function executeOnce(
  ctx: CoordinationContext, command: CoordinationCommand, key: string,
  execute: (replay?: CommandResult) => Promise<CommandResult>,
): Promise<CoordinationWriteResult["receipt"]> {
  const { tx, companyId, userId: actorUserId, generation: membershipGeneration } = ctx;
  const idempotencyKey = digest([companyId, actorUserId, key]);
  const hash = requestHash(command);
  // Serialize even the first concurrent use of a key. The unique constraint
  // is the final backstop. Never lock/update the append-only receipt itself.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${idempotencyKey}, 0))`);
  const [existing] = await tx.select().from(coordinationReceipts).where(and(
    eq(coordinationReceipts.companyId, companyId), eq(coordinationReceipts.actorUserId, actorUserId),
    eq(coordinationReceipts.idempotencyKey, idempotencyKey),
  ));
  if (existing) {
    const replay = replayTarget(existing, membershipGeneration, hash);
    // The owning branch must lock and authorize the live object before even
    // the receipt id can be acknowledged. No saved response is replayed.
    const current = await execute(replay);
    if (current.targetId !== replay.targetId) throw invisible();
    return { id: existing.id, replayed: true };
  }

  const { targetId, version } = await execute();
  // This private audit row commits with the mutation. General activity is
  // company-visible and would expose private interactions to plugins.
  const [receipt] = await tx.insert(coordinationReceipts).values({
    companyId, actorUserId, membershipGeneration, idempotencyKey, requestHash: hash,
    action: command.action, targetId, version,
  }).returning({ id: coordinationReceipts.id });
  if (!receipt) throw invisible();
  return { id: receipt.id, replayed: false };
}
