import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, sql } from "drizzle-orm";
import { deviceJobs as jobs } from "@paperclipai/db";
import type { DeviceLease, DeviceRequest } from "@paperclipai/shared/validators/devices";
import { conflict } from "../../errors.js";
import { invisible, type CoordinationContext } from "../coordination/context.js";
import type { Binding } from "./access.js";
import { completedVersion, type DeviceOutcome } from "./device-receipts.js";

const leaseLifetime = 5 * 60 * 1000;

function scope(ctx: CoordinationContext, binding: Binding) {
  return and(
    eq(jobs.companyId, ctx.companyId), eq(jobs.bindingId, binding.id), eq(jobs.generation, binding.generation),
    eq(jobs.issueId, binding.issueId), eq(jobs.cardVersion, binding.cardVersion),
  );
}

function nonceHash(nonce: string) {
  return createHash("sha256").update(nonce, "ascii").digest("hex");
}

// Only a human start/retry can put a job in waiting. Never turn a lost poll,
// an expired lease or a check into authority for another attempt.
export async function poll(ctx: CoordinationContext, binding: Binding): Promise<DeviceOutcome> {
  const waiting = and(scope(ctx, binding), eq(jobs.status, "waiting"));
  const [job] = await ctx.tx.select({
    id: jobs.id, version: jobs.version, fencingToken: jobs.fencingToken,
  }).from(jobs).where(waiting).limit(1).for("update");
  if (!job) return { status: "idle", lease: null, version: binding.generation };
  // Reserve a final version for completion or cancellation.
  if (job.fencingToken >= 2147483647 || job.version >= 2147483646) throw conflict("Device attempts exhausted");

  const now = (await ctx.now()).getTime();
  const expiresAt = Math.min(now + leaseLifetime, binding.expiresAt.getTime(),
    ctx.accessExpiresAt === null ? Infinity : Date.parse(ctx.accessExpiresAt));
  if (!Number.isFinite(expiresAt) || expiresAt <= now) throw invisible();
  const lease: DeviceLease = {
    jobId: job.id, issueId: binding.issueId, cardVersion: binding.cardVersion,
    fencingToken: job.fencingToken + 1, nonce: randomBytes(32).toString("base64url"), expiresAt,
  };
  const leaseExpiresAt = new Date(expiresAt);
  ctx.validUntil(leaseExpiresAt);
  const [claimed] = await ctx.tx.update(jobs).set({
    status: "leased", version: job.version + 1, fencingToken: lease.fencingToken,
    nonceHash: nonceHash(lease.nonce), leaseExpiresAt,
  }).where(and(waiting, eq(jobs.id, job.id), eq(jobs.version, job.version),
    eq(jobs.fencingToken, job.fencingToken))).returning({ version: jobs.version });
  if (!claimed) throw conflict("Device job changed");
  return { status: "leased", lease, version: claimed.version };
}

export async function resolveLease(
  ctx: CoordinationContext, binding: Binding, request: Extract<DeviceRequest, { action: "check" | "complete" }>,
): Promise<DeviceOutcome> {
  const { lease } = request;
  const stopped = { status: "stopped", lease: null, version: binding.generation } as const;
  if (lease.issueId !== binding.issueId || lease.cardVersion !== binding.cardVersion
      || lease.expiresAt > binding.expiresAt.getTime()) return stopped;

  if (request.action === "check") {
    const version = await completedVersion(ctx, binding, lease);
    if (version !== undefined) return { status: "accepted", lease, version };
  }

  const expiresAt = new Date(lease.expiresAt);
  const active = and(
    scope(ctx, binding), eq(jobs.id, lease.jobId), eq(jobs.status, "leased"),
    eq(jobs.fencingToken, lease.fencingToken), eq(jobs.nonceHash, nonceHash(lease.nonce)),
    eq(jobs.leaseExpiresAt, expiresAt), gt(jobs.leaseExpiresAt, sql`clock_timestamp()`),
  );
  // The binding lock is held across this lookup/update and the private receipt.
  // Keep the exact SQL predicate on the mutation itself and recheck time at commit.
  const [current] = request.action === "check"
    ? await ctx.tx.select({ version: jobs.version }).from(jobs).where(active)
    : await ctx.tx.update(jobs).set({
      status: request.result.status, result: request.result, leaseExpiresAt: null, version: sql`${jobs.version} + 1`,
    }).where(active).returning({ version: jobs.version });
  if (!current) return stopped;
  ctx.validUntil(expiresAt);
  return { status: request.action === "check" ? "leased" : "accepted", lease, version: current.version };
}
