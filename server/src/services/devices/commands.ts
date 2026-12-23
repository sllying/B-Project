import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { deviceBindings as bindings, deviceJobs as jobs } from "@paperclipai/db";
import {
  DEVICE_BINDING_TTL_MS, DEVICE_CLOCK_SKEW_MS, DEVICE_REGISTRATION_TTL_MS, type DeviceCommand,
} from "@paperclipai/shared";
import { conflict, unprocessable } from "../../errors.js";
import { assertVersion, invisible, type CoordinationContext } from "../coordination/context.js";
import { planDigest } from "../coordination/plan-rules.js";
import { currentDeviceCard, lockedBinding, ownBindings, type Binding, type DeviceCard } from "./access.js";
import { createDeviceServerKey, signDevicePairing } from "./keys.js";
import { deviceKeyFingerprint, deviceMessageHash, verifyDeviceRegistration } from "./signatures.js";

type Pair = Extract<DeviceCommand, { action: "pair" }>;
type ChangeJob = Extract<DeviceCommand, { action: "cancel" | "retry" }>;
type Effect = { bindingId: string; targetId: string; version: number };

export function registrationWindow(issuedAt: number, now: Date, authorizedUntil: Date) {
  const cutoff = issuedAt + DEVICE_REGISTRATION_TTL_MS;
  if (issuedAt > now.getTime() + DEVICE_CLOCK_SKEW_MS || cutoff <= now.getTime()) {
    throw conflict("请使用本机新生成的登记包");
  }
  const expiresAt = new Date(Math.min(now.getTime() + DEVICE_BINDING_TTL_MS, authorizedUntil.getTime()));
  if (!(expiresAt > now)) throw invisible();
  return { cutoff: new Date(cutoff), expiresAt };
}

async function pair(
  ctx: CoordinationContext, sessionId: string, origin: string, card: DeviceCard, { registration }: Pair,
): Promise<Effect> {
  if (!verifyDeviceRegistration(registration)) throw unprocessable("登记包无效");
  const { companyId, userId, viewerRevision, generation: membershipGeneration } = ctx;
  const { scope, devicePublicKey, protocol, capability } = registration;
  const registrationHash = deviceMessageHash(registration);
  // Different request keys can still refer to the same registration. Stop
  // before generating any new key for an already admitted package. The PG
  // uniqueness constraint also covers other sessions hidden by RLS.
  const lock = planDigest(["devices.register", companyId, registrationHash]);
  await ctx.tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lock}, 0))`);
  const [existing] = await ctx.tx.select({ id: bindings.id }).from(bindings).where(and(
    ownBindings(ctx, sessionId), eq(bindings.registrationHash, registrationHash),
  ));
  if (existing) throw conflict("登记包已使用，请先核对原回执");
  const createdAt = await ctx.now();
  const { cutoff, expiresAt } = registrationWindow(registration.issuedAt, createdAt, card.expiresAt);
  ctx.validUntil(cutoff);
  ctx.validUntil(expiresAt);
  const bindingId = randomUUID();
  const generation = 1;
  const deviceFingerprint = deviceKeyFingerprint(devicePublicKey);
  const identity = { companyId, bindingId, generation, deviceFingerprint, scope };
  const key = await createDeviceServerKey(identity);
  const pairing = await signDevicePairing({
    ...identity, protocol, capability, kind: "pair", registrationHash, origin, serverPublicKey: key.serverPublicKey,
    issuedAt: createdAt.getTime(), expiresAt: expiresAt.getTime(),
  }, key);
  // Only the canonical digest of the self-signed registration survives.
  // Never save the pairing code. Persist the original response signature
  // atomically so a read-only receipt lookup never needs to sign again.
  const [created] = await ctx.tx.insert(bindings).values({
    id: bindingId, companyId, userId, sessionId, membershipGeneration, viewerRevision,
    issueId: card.issueId, cardVersion: card.version, generation, createdAt, expiresAt, origin,
    devicePublicKey, deviceFingerprint, scope, registrationHash, ...key, pairingSignature: pairing.signature,
  }).onConflictDoNothing({ target: [bindings.companyId, bindings.registrationHash] }).returning({ id: bindings.id });
  if (!created) throw conflict("登记包已使用，请先核对原回执");
  return { bindingId, targetId: bindingId, version: generation };
}

async function start(ctx: CoordinationContext, binding: Binding): Promise<Effect> {
  // The binding lock serializes admission with device polls. Even an expired
  // lease stays reserved until the human explicitly cancels or retries it.
  const [live] = await ctx.tx.select({ id: jobs.id }).from(jobs).where(and(
    eq(jobs.companyId, ctx.companyId), eq(jobs.bindingId, binding.id), inArray(jobs.status, ["waiting", "leased"]),
  )).limit(1);
  if (live) throw conflict("请先核对本机在途作业");
  const [job] = await ctx.tx.insert(jobs).values({
    companyId: ctx.companyId, bindingId: binding.id, generation: binding.generation,
    issueId: binding.issueId, cardVersion: binding.cardVersion, createdAt: sql`clock_timestamp()`,
  }).returning({ id: jobs.id, version: jobs.version });
  if (!job) throw invisible();
  return { bindingId: binding.id, targetId: job.id, version: job.version };
}

type JobState = Pick<typeof jobs.$inferSelect, "status" | "leaseExpiresAt" | "fencingToken">;

export function nextJobState(action: ChangeJob["action"], job: JobState, now: Date) {
  if (action === "cancel") {
    if (job.status !== "waiting" && job.status !== "leased") throw conflict("作业已结束");
    return "cancelled" as const;
  }
  const expired = job.status === "leased" && job.leaseExpiresAt && job.leaseExpiresAt <= now;
  if ((!expired && job.status !== "failed" && job.status !== "expired") || job.fencingToken >= 2147483647) {
    throw conflict("本次作业不可重试");
  }
  return "waiting" as const;
}

async function changeJob(
  ctx: CoordinationContext, sessionId: string, origin: string, card: DeviceCard, command: ChangeJob,
): Promise<Effect> {
  const target = and(eq(jobs.companyId, ctx.companyId), eq(jobs.id, command.jobId),
    eq(jobs.issueId, card.issueId), eq(jobs.cardVersion, card.version));
  const [candidate] = await ctx.tx.select({ bindingId: jobs.bindingId }).from(jobs).where(target);
  if (!candidate) throw invisible();
  const binding = await lockedBinding(ctx, sessionId, candidate.bindingId, card, origin);
  if (!binding.confirmedAt) throw invisible();
  const scoped = and(target, eq(jobs.bindingId, binding.id), eq(jobs.generation, binding.generation));
  const [job] = await ctx.tx.select({
    version: jobs.version, status: jobs.status, leaseExpiresAt: jobs.leaseExpiresAt, fencingToken: jobs.fencingToken,
  }).from(jobs).where(scoped).for("update");
  if (!job) throw invisible();
  assertVersion(job.version, command.jobVersion);
  const status = nextJobState(command.action, job, await ctx.now());
  // Keep the fence. Only the next signed device claim may increment it.
  const [updated] = await ctx.tx.update(jobs).set({
    status, version: job.version + 1, nonceHash: null, leaseExpiresAt: null, result: null,
  }).where(and(scoped, eq(jobs.version, job.version), eq(jobs.status, job.status),
    eq(jobs.fencingToken, job.fencingToken))).returning({ version: jobs.version });
  if (!updated) throw conflict("作业版本已变化");
  return { bindingId: binding.id, targetId: command.jobId, version: updated.version };
}

export async function applyCommand(
  ctx: CoordinationContext, sessionId: string, origin: string | null, command: DeviceCommand,
): Promise<Effect> {
  if (command.action === "revoke") {
    // The PG guard verifies original session or current owner, increments
    // the generation and cancels outstanding jobs under the binding lock.
    const { bindingId, generation } = command;
    const [row] = await ctx.tx.execute<{ version: number | null }>(sql`
      select devices.revoke_binding(${ctx.companyId}::uuid, ${bindingId}::uuid, ${generation}) as version
    `);
    if (row?.version !== generation + 1) throw invisible();
    return { bindingId, targetId: bindingId, version: row.version };
  }
  if (!origin) throw conflict("当前未开放桌面设备");
  const card = await currentDeviceCard(ctx, command.issueId, true);
  assertVersion(card.version, command.expectedVersion);
  if (command.action === "pair") return pair(ctx, sessionId, origin, card, command);
  if (command.action === "start") {
    const binding = await lockedBinding(ctx, sessionId, command.bindingId, card, origin);
    assertVersion(binding.generation, command.generation);
    if (!binding.confirmedAt) throw conflict("请先在原机确认设备绑定");
    return start(ctx, binding);
  }
  return changeJob(ctx, sessionId, origin, card, command);
}
