import { and, eq, sql } from "drizzle-orm";
import { deviceReceipts as receipts } from "@paperclipai/db";
import {
  devicePairingSchema, type DeviceCommand, type DevicePairing, type DeviceWriteResult,
} from "@paperclipai/shared";
import { invisible, type CoordinationContext } from "../coordination/context.js";
import { planDigest } from "../coordination/plan-rules.js";
import { replayTarget } from "../coordination/receipts.js";
import { currentDeviceCard, type Binding } from "./access.js";
import { deviceBoard } from "./board.js";
import { applyCommand } from "./commands.js";
import { deviceMessageHash, verifyDevicePairing } from "./signatures.js";

export type DeviceOperation = { command: DeviceCommand; key: string };

export function requestIdentity(
  ctx: Pick<CoordinationContext, "companyId" | "userId">, { command, key }: DeviceOperation,
) {
  return {
    idempotencyKey: planDigest(["devices.board", ctx.companyId, ctx.userId, key]),
    requestHash: planDigest(["devices.board.v1", command]),
  };
}

async function existing(ctx: CoordinationContext, sessionId: string, operation: DeviceOperation) {
  const identity = requestIdentity(ctx, operation);
  const [row] = await ctx.tx.select().from(receipts).where(and(
    eq(receipts.companyId, ctx.companyId), eq(receipts.actorUserId, ctx.userId),
    eq(receipts.sessionId, sessionId), eq(receipts.membershipGeneration, ctx.generation),
    eq(receipts.source, "board"), eq(receipts.idempotencyKey, identity.idempotencyKey),
  ));
  if (!row) return null;
  const { command } = operation;
  const { targetId, version } = replayTarget(row, ctx.generation, identity.requestHash);
  if (row.action !== command.action ||
      ("bindingId" in command && row.bindingId !== command.bindingId) ||
      ("jobId" in command && targetId !== command.jobId) ||
      ((command.action === "revoke" || command.action === "pair") && targetId !== row.bindingId) ||
      (command.action === "revoke" && version !== command.generation + 1)) throw invisible();
  return row;
}

export async function acceptOnce(
  ctx: CoordinationContext, sessionId: string, origin: string | null, operation: DeviceOperation,
) {
  const { companyId, userId: actorUserId, generation: membershipGeneration, tx } = ctx;
  const identity = requestIdentity(ctx, operation);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${identity.idempotencyKey}, 0))`);
  const previous = await existing(ctx, sessionId, operation);
  // A replay still goes through the fresh, authorized view before release.
  if (previous) return { id: previous.id, replayed: true };
  const effect = await applyCommand(ctx, sessionId, origin, operation.command);
  // This private append-only receipt is the activity record. Company-wide
  // activity would disclose a member's device interactions to plugins.
  const [receipt] = await tx.insert(receipts).values({
    ...identity, ...effect, companyId, actorUserId, sessionId, membershipGeneration,
    source: "board", action: operation.command.action, createdAt: sql`clock_timestamp()`,
  }).returning({ id: receipts.id });
  if (!receipt) throw invisible();
  return { id: receipt.id, replayed: false };
}

async function originalPairing(
  ctx: CoordinationContext, row: Binding, command: Extract<DeviceCommand, { action: "pair" }>,
): Promise<DevicePairing> {
  const { registration } = command;
  if (row.registrationHash !== deviceMessageHash(registration) || row.devicePublicKey !== registration.devicePublicKey ||
      row.scope !== registration.scope || row.confirmedAt || row.revokedAt) throw invisible();
  const [stored] = await ctx.tx.execute<{ signature: string | null }>(sql`
    select devices.pairing_signature(${ctx.companyId}::uuid, ${row.id}::uuid, ${row.generation}) as signature
  `);
  if (!stored?.signature) throw invisible();
  const pairing = devicePairingSchema.parse({
    kind: "pair", protocol: registration.protocol, capability: registration.capability, scope: row.scope,
    companyId: ctx.companyId, bindingId: row.id, generation: row.generation, deviceFingerprint: row.deviceFingerprint,
    registrationHash: row.registrationHash, serverPublicKey: row.serverPublicKey, origin: row.origin,
    issuedAt: row.createdAt.getTime(), expiresAt: row.expiresAt.getTime(), signature: stored.signature,
  });
  if (!verifyDevicePairing(pairing, row.serverPublicKey)) throw invisible();
  return pairing;
}

// Lookup never calls admission. A missing row may still be in flight. Once an
// operation commits, re-read only the current projection, never a cached board.
export async function lookupReceipt(
  ctx: CoordinationContext, sessionId: string, origin: string | null, sessionExpiresAt: Date,
  operation: DeviceOperation, admission?: DeviceWriteResult["receipt"],
): Promise<DeviceWriteResult> {
  const row = await existing(ctx, sessionId, operation);
  if (!row || (admission && row.id !== admission.id)) throw invisible();
  const { command } = operation;
  const { board, live } = await deviceBoard(ctx, sessionId, origin, sessionExpiresAt, row.bindingId);
  let pairing: DevicePairing | null = null;
  const item = board.bindings.find((binding) => binding.id === row.bindingId);
  if (command.action === "revoke") {
    // A foreign revoked row may already have rolled out of the owner's top
    // 100. Their own session-scoped revocation receipt is still authoritative.
    if (ctx.role !== "owner" && (!item?.mine || item.status !== "revoked")) throw invisible();
  } else {
    if (!item?.mine || item.issueId !== command.issueId || item.cardVersion !== command.expectedVersion) throw invisible();
    const binding = live.get(row.bindingId);
    if (!binding) {
      // Expired/disabled/revoked devices cannot issue work. A still-authorized
      // executor may check only the id of their past operation.
      const card = await currentDeviceCard(ctx, command.issueId, false);
      if (card.version !== command.expectedVersion) throw invisible();
    } else if (command.action === "pair" && item.status === "pending") {
      if (binding.generation !== row.version) throw invisible();
      pairing = await originalPairing(ctx, binding, command);
    }
  }
  return { board, receipt: admission ?? { id: row.id, replayed: true }, pairing };
}
