import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { deviceBindings as bindings, deviceJobs as jobs } from "@paperclipai/db";
import type { DeviceBinding, DeviceBoard, DeviceJob } from "@paperclipai/shared";
import { invisible, type CoordinationContext } from "../coordination/context.js";
import { expectedRejection } from "../execution/action-policy.js";
import { bindingFields, currentDeviceCard, currentScope, ownBindings, type Binding } from "./access.js";

type Summary = Pick<Binding, "id" | "generation" | "deviceFingerprint" | "revokedAt" | "confirmedAt" | "expiresAt">;
type CardRef = Pick<Binding, "issueId" | "cardVersion">;
const summaryFields = {
  id: bindings.id, generation: bindings.generation, deviceFingerprint: bindings.deviceFingerprint,
  issueId: bindings.issueId, cardVersion: bindings.cardVersion, origin: bindings.origin,
  expiresAt: bindings.expiresAt, createdAt: bindings.createdAt, confirmedAt: bindings.confirmedAt, revokedAt: bindings.revokedAt,
};
type Candidate = Pick<Binding, keyof typeof summaryFields>;

export function projectBinding(row: Summary, now: Date, valid: boolean, mine?: CardRef): DeviceBinding {
  const status = row.revokedAt ? "revoked" : row.expiresAt <= now ? "expired" :
    !valid ? "invalid" : row.confirmedAt ? "active" : "pending";
  return {
    id: row.id, generation: row.generation, deviceFingerprint: row.deviceFingerprint,
    expiresAt: row.expiresAt.toISOString(), status, mine: !!mine,
    issueId: mine?.issueId ?? null, cardVersion: mine?.cardVersion ?? null,
  };
}

// A different login of this same account is also a foreign binding. The PG
// owner projection contains no card reference, identity, scope or job data.
async function ownerRows(ctx: CoordinationContext) {
  if (ctx.role !== "owner") return [];
  const rows = await ctx.tx.execute<{
    id: string; generation: number; device_fingerprint: string; expires: string;
    confirmed: string | null; revoked: string | null;
  }>(sql`
    select id, generation, device_fingerprint, extract(epoch from expires_at) * 1000 as expires,
      extract(epoch from confirmed_at) * 1000 as confirmed, extract(epoch from revoked_at) * 1000 as revoked
    from devices.owner_bindings(${ctx.companyId}::uuid) limit 100
  `);
  return rows.map((row) => ({
    id: row.id, generation: row.generation, deviceFingerprint: row.device_fingerprint,
    expiresAt: new Date(Number(row.expires)), confirmedAt: row.confirmed ? new Date(Number(row.confirmed)) : null,
    revokedAt: row.revoked ? new Date(Number(row.revoked)) : null,
  }));
}

const jobFields = {
  id: jobs.id, version: jobs.version, issueId: jobs.issueId, cardVersion: jobs.cardVersion,
  bindingId: jobs.bindingId, generation: jobs.generation, status: jobs.status, createdAt: jobs.createdAt,
  leaseExpiresAt: jobs.leaseExpiresAt, result: jobs.result,
};
type Job = Pick<typeof jobs.$inferSelect, keyof typeof jobFields>;

export function projectJob(row: Job, now: Date): DeviceJob {
  // A read never advances version, frees the binding or requeues work.
  const expired = row.status === "leased" && row.leaseExpiresAt && row.leaseExpiresAt <= now;
  return {
    id: row.id, version: row.version, issueId: row.issueId, cardVersion: row.cardVersion, bindingId: row.bindingId,
    status: expired ? "expired" : row.status, createdAt: row.createdAt.toISOString(),
    leaseExpiresAt: expired ? null : row.leaseExpiresAt?.toISOString() ?? null, result: row.result,
  };
}

// Check one scope per Issue in stable order before acquiring any binding
// locks. Failed probes must not prevent revocation or disclose old results.
async function liveBindings(
  ctx: CoordinationContext, sessionId: string, origin: string | null, rows: Candidate[], sessionExpiresAt: Date,
) {
  const live = new Map<string, Binding>();
  if (!origin || ctx.role === "viewer") return live;
  const now = await ctx.now();
  const candidates = rows.filter((row) => !row.revokedAt && row.origin === origin && row.expiresAt > now);
  const ids: string[] = [];
  for (const issueId of [...new Set(candidates.map((row) => row.issueId))].sort()) {
    const probe = ctx.fork();
    probe.validUntil(sessionExpiresAt, true);
    try {
      const card = await currentDeviceCard(probe, issueId, false);
      const matches = candidates.filter((row) => currentScope(row, card, origin));
      if (!matches.length) continue;
      ids.push(...matches.map((row) => row.id));
      probe.accept();
    } catch (error) {
      if (!expectedRejection(error)) throw error;
    }
  }
  if (!ids.length) return live;
  const locked = await ctx.tx.select({
    ...bindingFields,
    active: sql<boolean>`devices.active_binding(${bindings.companyId}, ${bindings.id}, ${bindings.generation})`,
  }).from(bindings).where(and(
    ownBindings(ctx, sessionId), inArray(bindings.id, ids),
  )).orderBy(asc(bindings.id)).for("share");
  // Binding scope and expiry are immutable. Recheck mutable state after
  // waiting on concurrent confirmations and revocations.
  for (const { active, ...row } of locked) {
    if (row.revokedAt) {
      const previous = rows.find((item) => item.id === row.id);
      if (previous) {
        previous.generation = row.generation;
        previous.revokedAt = row.revokedAt;
      }
    } else if (row.origin === origin && (!row.confirmedAt || active)) {
      live.set(row.id, row);
    }
  }
  return live;
}

export async function deviceBoard(
  ctx: CoordinationContext, sessionId: string, origin: string | null, sessionExpiresAt: Date, focusId?: string,
) {
  const own = await ctx.tx.select(summaryFields).from(bindings).where(ownBindings(ctx, sessionId)).orderBy(
    desc(sql`${bindings.id} = ${focusId ?? null}::uuid`),
    desc(sql`${bindings.revokedAt} is null and ${bindings.expiresAt} > statement_timestamp()`),
    desc(bindings.createdAt), asc(bindings.id),
  ).limit(100);
  const live = await liveBindings(ctx, sessionId, origin, own, sessionExpiresAt);
  const others = await ownerRows(ctx);
  const now = await ctx.now();
  const items = [
    ...own.map((row) => projectBinding(live.get(row.id) ?? row, now, live.has(row.id), row)),
    ...others.map((row) => projectBinding(row, now, !!origin)),
  ];
  function priority(row: DeviceBinding) {
    if (row.id === focusId) return 0;
    if (row.status === "active" || row.status === "pending") return 1;
    // Switching off masks unexpired foreign bindings as invalid, but the
    // owner must still be able to revoke them before devices are re-enabled.
    if (row.status === "invalid") return !origin && !row.mine ? 1 : 2;
    return 3;
  }
  const selected = items.sort((a, b) => priority(a) - priority(b)).slice(0, 100);
  const active = selected.filter((row) => row.mine && row.status === "active").map((row) => row.id);
  for (const item of selected) {
    if (item.mine && (item.status === "active" || item.status === "pending")) {
      ctx.validUntil(new Date(item.expiresAt), true);
    }
  }
  const visibleJobs = active.length ? await ctx.tx.select(jobFields).from(jobs).where(and(
    eq(jobs.companyId, ctx.companyId), inArray(jobs.bindingId, active),
  )).orderBy(desc(sql`${jobs.status} in ('waiting','leased')`), desc(jobs.createdAt), asc(jobs.id)).limit(100) : [];
  const asOf = await ctx.now();
  const board: DeviceBoard = {
    companyId: ctx.companyId, userId: ctx.userId, viewerRevision: ctx.viewerRevision,
    accessExpiresAt: ctx.accessExpiresAt, enabled: !!origin, canManage: ctx.role === "owner", bindings: selected,
    jobs: visibleJobs.map((row) => {
      const binding = live.get(row.bindingId);
      if (!binding || row.generation !== binding.generation || row.issueId !== binding.issueId ||
          row.cardVersion !== binding.cardVersion) throw invisible();
      const job = projectJob(row, asOf);
      if (job.leaseExpiresAt) ctx.validUntil(new Date(job.leaseExpiresAt), true);
      return job;
    }),
  };
  return { board, live };
}
