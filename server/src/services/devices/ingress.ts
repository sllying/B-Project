import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { deviceBindings as bindings, type Db } from "@paperclipai/db";
import {
  DEVICE_CLOCK_SKEW_MS, type DeviceRequest, type DeviceResponse,
} from "@paperclipai/shared/validators/devices";
import { forbidden } from "../../errors.js";
import { withCoordination } from "../coordination/access.js";
import { invisible, type CoordinationContext } from "../coordination/context.js";
import { lockDeviceAccess, type Binding } from "./access.js";
import { freshRequest, recordDeviceReceipt, type DeviceOutcome } from "./device-receipts.js";
import { signDeviceResponse } from "./keys.js";
import { poll, resolveLease } from "./leases.js";
import { verifyDeviceRequest } from "./signatures.js";

type Lookup = { user_id: string; session_id: string; viewer_revision: string; device_public_key: string };

async function execute(ctx: CoordinationContext, binding: Binding, request: DeviceRequest): Promise<DeviceOutcome> {
  if (request.action === "confirm") {
    // A second explicit confirmation can acknowledge the first one, without
    // changing the original confirmation time or extending any authority.
    if (!binding.confirmedAt) {
      const [confirmed] = await ctx.tx.update(bindings).set({ confirmedAt: sql`clock_timestamp()` }).where(and(
        eq(bindings.companyId, ctx.companyId), eq(bindings.id, binding.id), eq(bindings.generation, binding.generation),
        isNull(bindings.revokedAt), isNull(bindings.confirmedAt), gt(bindings.expiresAt, sql`clock_timestamp()`),
      )).returning({ id: bindings.id });
      if (!confirmed) throw invisible();
    }
    return { status: "confirmed", lease: null, version: binding.generation };
  }
  if (!binding.confirmedAt) throw invisible();
  if (request.action === "poll") return poll(ctx, binding);
  if (request.action === "check" || request.action === "complete") return resolveLease(ctx, binding, request);
  throw invisible();
}

export async function deviceIngress(db: Db, request: DeviceRequest, origin: string): Promise<DeviceResponse> {
  const { companyId, bindingId, generation, deviceFingerprint, scope } = request;
  // This narrow function exposes neither a session token nor any signing
  // material. Do not enter the original user's authorization context on a
  // caller-supplied identity, or even on a known binding without proof.
  const [lookup] = await db.execute<Lookup>(sql`
    select user_id, session_id, viewer_revision, device_public_key
    from devices.lookup_device(${companyId}::uuid, ${bindingId}::uuid, ${generation}, ${deviceFingerprint}, ${scope})
  `);
  if (!lookup || !verifyDeviceRequest(request, lookup.device_public_key)) throw forbidden();

  const actor = { companyId, userId: lookup.user_id, sessionId: lookup.session_id };
  return withCoordination(db, actor, lookup.viewer_revision, true, async (ctx) => {
    const binding = await lockDeviceAccess(ctx, actor.sessionId, request, origin);
    if (binding.devicePublicKey !== lookup.device_public_key) throw invisible();
    // Check skew after all authority locks and make the deadline survive
    // receipt/key loading and the P2 final authorization pass as well.
    const now = (await ctx.now()).getTime();
    if (Math.abs(now - request.issuedAt) > DEVICE_CLOCK_SKEW_MS) throw forbidden();
    ctx.validUntil(new Date(request.issuedAt + DEVICE_CLOCK_SKEW_MS + 1));
    const identity = await freshRequest(ctx, binding, request);
    const outcome = await execute(ctx, binding, request);
    await recordDeviceReceipt(ctx, binding, request, identity, outcome);

    // Sign inside the same transaction. Failure rolls back both the effect
    // and its receipt. No caller receives the response until after commit.
    const [key] = await ctx.tx.execute<{ material: Record<string, unknown> | null }>(sql`
      select devices.signing_material(${companyId}::uuid, ${bindingId}::uuid, ${generation}) as material
    `);
    if (!key?.material) throw invisible();
    const issuedAt = (await ctx.now()).getTime();
    if (issuedAt < now || issuedAt >= binding.expiresAt.getTime()
        || (outcome.status === "leased" && issuedAt >= outcome.lease.expiresAt)) throw invisible();
    const { version: _version, ...response } = outcome;
    return signDeviceResponse({
      kind: "response", protocol: request.protocol, capability: request.capability,
      companyId, bindingId, generation, deviceFingerprint, scope,
      requestId: request.requestId, requestHash: identity.requestHash, issuedAt, ...response,
    }, { serverPublicKey: binding.serverPublicKey, serverPrivateKeyMaterial: key.material });
  });
}
