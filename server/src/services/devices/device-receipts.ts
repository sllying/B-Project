import { and, eq, sql } from "drizzle-orm";
import { deviceReceipts as receipts } from "@paperclipai/db";
import type { DeviceLease, DeviceRequest } from "@paperclipai/shared/validators/devices";
import { conflict } from "../../errors.js";
import { invisible, type CoordinationContext } from "../coordination/context.js";
import { planDigest } from "../coordination/plan-rules.js";
import type { Binding } from "./access.js";
import { deviceMessageHash } from "./signatures.js";

export type DeviceOutcome = { version: number } & (
  | { status: "confirmed" | "idle" | "stopped"; lease: null }
  | { status: "leased" | "accepted"; lease: DeviceLease }
);

function source(ctx: CoordinationContext, binding: Binding) {
  return and(
    eq(receipts.companyId, ctx.companyId), eq(receipts.actorUserId, ctx.userId),
    eq(receipts.membershipGeneration, ctx.generation), eq(receipts.source, "device"),
    eq(receipts.bindingId, binding.id), eq(receipts.sessionId, binding.sessionId),
  );
}

// Only check can acknowledge an earlier completion. Match the entire lease,
// including its original deadline, even when the job has since been retried.
export async function completedVersion(ctx: CoordinationContext, binding: Binding, lease: DeviceLease) {
  const [receipt] = await ctx.tx.select({ version: receipts.version }).from(receipts).where(and(
    source(ctx, binding), eq(receipts.action, "complete"), eq(receipts.responseStatus, "accepted"),
    eq(receipts.targetId, lease.jobId), eq(receipts.leaseHash, planDigest(lease)),
  ));
  return receipt?.version;
}

// The binding row lock serializes all requests for this idempotency domain.
// A duplicate poll must never reproduce the nonce or acquire different work.
export async function freshRequest(ctx: CoordinationContext, binding: Binding, request: DeviceRequest) {
  const idempotencyKey = planDigest(["cap/1", ctx.companyId, binding.id, request.requestId]);
  const [prior] = await ctx.tx.select({ id: receipts.id }).from(receipts).where(and(
    source(ctx, binding), eq(receipts.idempotencyKey, idempotencyKey),
  ));
  if (prior) throw conflict("Device request already processed");
  return { idempotencyKey, requestHash: deviceMessageHash(request) };
}

// As in P3, use the private append-only audit in the mutation transaction.
// Never publish pairing, poll or result details to company-wide activity.
export async function recordDeviceReceipt(
  ctx: CoordinationContext, binding: Binding, request: DeviceRequest,
  identity: Awaited<ReturnType<typeof freshRequest>>, outcome: DeviceOutcome,
) {
  const [receipt] = await ctx.tx.insert(receipts).values({
    ...identity, companyId: ctx.companyId, actorUserId: ctx.userId, membershipGeneration: ctx.generation,
    sessionId: binding.sessionId, source: "device", action: request.action, bindingId: binding.id,
    targetId: outcome.lease?.jobId ?? binding.id, version: outcome.version,
    responseStatus: outcome.status,
    leaseHash: request.action === "complete" && outcome.status === "accepted" ? planDigest(outcome.lease) : null,
    createdAt: sql`clock_timestamp()`,
  }).returning({ id: receipts.id });
  if (!receipt) throw invisible();
}
