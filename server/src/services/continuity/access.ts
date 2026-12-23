import { isDeepStrictEqual } from "node:util";
import { and, eq, sql } from "drizzle-orm";
import { authSessions, companies, companyMemberships, type Db } from "@paperclipai/db";
import {
  CONTINUITY_SNAPSHOT_TTL_MS, continuityPolicySchema, coordinationRevisionSchema,
} from "@paperclipai/shared";
import { HttpError } from "../../errors.js";
import { isManualOnly } from "../agent-invokability.js";
import { withFreshAuthorizationReads } from "../authorization-read-scope.js";
import { withCoordination, type ProjectionContext } from "../coordination/access.js";
import { changedViewer, invisible } from "../coordination/context.js";
import { activeHumanMembership } from "../quote-access.js";
import { isTransientLockContention, postgresErrorCode } from "../transient-lock-contention.js";
import { utc, type ContinuityContext, type ContinuityRead, type ContinuityRequest } from "./context.js";
import { volumeLimit } from "./files.js";

export function changedSelection() {
  return new HttpError(412, "权限、期限或所选内容已变化，请刷新后重新核对。");
}

type PolicyRow = {
  state: string;
  effectiveAt: string | null;
  readOnlyUntil: string | null;
  retainUntil: string | null;
  backupRotateAt: string | null;
  pointsPolicy: string | null;
};

function iso(value: string | null) {
  return value === null ? null : new Date(value).toISOString();
}

// P2 has already locked this session and the human membership. Include the
// session deadline in the delivery limit even when no object grant expires.
async function admission(ctx: ProjectionContext, sessionId: string) {
  const [session] = await ctx.tx.select({ expiresAt: authSessions.expiresAt }).from(authSessions)
    .innerJoin(companyMemberships, eq(companyMemberships.principalId, authSessions.userId))
    .where(and(
      eq(authSessions.id, sessionId), eq(authSessions.userId, ctx.userId),
      sql`${authSessions.expiresAt} > clock_timestamp()`,
      eq(companyMemberships.companyId, ctx.companyId), activeHumanMembership(),
      eq(companyMemberships.quoteAccessGeneration, ctx.generation),
    ));
  if (!session?.expiresAt) throw invisible();
  ctx.validUntil(session.expiresAt, true);

  const rows = await ctx.tx.execute<PolicyRow>(sql`
    select state, effective_at::text as "effectiveAt", read_only_until::text as "readOnlyUntil",
      retain_until::text as "retainUntil", backup_rotate_at::text as "backupRotateAt", points_policy as "pointsPolicy"
    from continuity.status(${ctx.companyId}::uuid)
  `);
  const row = rows[0];
  if (rows.length !== 1 || !row || row.state === "expired") throw invisible();
  const policy = continuityPolicySchema.parse({
    state: row.state, effectiveAt: iso(row.effectiveAt), readOnlyUntil: iso(row.readOnlyUntil),
    retainUntil: iso(row.retainUntil), backupRotateAt: iso(row.backupRotateAt), pointsPolicy: row.pointsPolicy,
  });
  // Sample the same wall clock as ctx.now() once here. Keep its full value
  // for metering, using milliseconds only for P2 deadlines and display.
  const [clock] = await ctx.tx.execute<{ asOf: string }>(sql`select ${utc(sql`clock_timestamp()`)} as "asOf"`);
  const asOf = clock?.asOf ?? "";
  const now = Date.parse(asOf);
  if (!Number.isFinite(now)) throw invisible();
  if (policy.state === "read_only") {
    if (Date.parse(policy.effectiveAt) > now) throw invisible();
    ctx.validUntil(new Date(policy.readOnlyUntil), true);
  }
  if (!ctx.accessExpiresAt || Date.parse(ctx.accessExpiresAt) <= now) throw invisible();
  return { policy, asOf, now };
}

type Mode = "board" | "catalog" | "snapshot";
const requestTimeoutMs = 30_000;

async function pass<T>(
  request: ContinuityRequest, signal: AbortSignal, mode: Mode,
  read: (ctx: ContinuityContext) => Promise<T>, previous?: ContinuityRead<unknown>,
): Promise<ContinuityRead<T>> {
  const { db, actor, revision, storage } = request;
  signal.throwIfAborted();
  // As in accounting-transaction, set isolation on the outer transaction.
  // PG READ ONLY forbids P2's FOR SHARE locks. Both inner transactions are
  // savepoints on this connection, and no continuity projection writes.
  return db.transaction(async (tx) => {
    signal.throwIfAborted();
    await tx.execute(sql`set local statement_timeout = '5s'`);
    if (previous) {
      // Use native accounting lock order (company before session/member).
      // Never infer contract state from the company's archive/pause flag.
      const [company] = await tx.select({ id: companies.id }).from(companies)
        .where(eq(companies.id, actor.companyId)).for("share");
      if (!company) throw invisible();
    }
    return withFreshAuthorizationReads(() => withCoordination<ContinuityRead<T>>(
      tx as unknown as Db, actor, revision, false, async (ctx) => {
        const canExport = ctx.role === "owner";
        if (!canExport && mode !== "board") throw invisible();
        const { policy, asOf, now } = await admission(ctx, actor.sessionId);
        if (previous && (canExport !== previous.canExport || !isDeepStrictEqual(policy, previous.policy)
          || ctx.viewerRevision !== previous.viewer.viewerRevision || asOf < previous.asOf)) {
          throw changedSelection();
        }
        // A newly extended session or grant cannot revive an expired capture.
        // Stop before fetching originals, then enforce the same bound at commit.
        const deadline = Math.min(
          Date.parse(ctx.accessExpiresAt!),
          previous?.viewer.accessExpiresAt ? Date.parse(previous.viewer.accessExpiresAt) : Infinity,
          mode === "snapshot" ? Date.parse(previous?.asOf ?? asOf) + CONTINUITY_SNAPSHOT_TTL_MS : Infinity,
        );
        const remaining = deadline - now;
        if (!(remaining > 0)) throw changedSelection();
        ctx.validUntil(new Date(deadline));
        const workSignal = remaining < requestTimeoutMs ? AbortSignal.any([signal, AbortSignal.timeout(remaining)]) : signal;
        signal.throwIfAborted();
        // Keep the live accessExpiresAt getter and the P2 fork/check machinery.
        const data = await read(Object.assign(ctx, { sessionId: actor.sessionId, asOf, storage, signal: workSignal })).catch(error => {
          if (workSignal.aborted && !signal.aborted) throw changedSelection();
          throw error;
        });
        if (workSignal.aborted && !signal.aborted) throw changedSelection();
        const { companyId, userId, viewerRevision } = ctx;
        return { policy, asOf, canExport, data, viewer: { companyId, userId, viewerRevision, accessExpiresAt: null } };
      },
      (result, accessExpiresAt) => {
        if (!accessExpiresAt || (previous && previous.viewer.accessExpiresAt !== accessExpiresAt)) throw changedSelection();
        return { ...result, viewer: { ...result.viewer, accessExpiresAt } };
      },
    ));
  }, { isolationLevel: previous ? "read committed" : "repeatable read" });
}

// Finish all serialization and checksums before reacquiring P2 authority.
// The second, independent transaction sees revocations even during the last
// projection. P2 checks issue grants, deadlines and the session at its end.
export async function readContinuity<T, Result>(
  request: ContinuityRequest, mode: Mode,
  capture: (ctx: ContinuityContext) => Promise<T>,
  assemble: (captured: ContinuityRead<T>) => Result,
  verify: (ctx: ContinuityContext, captured: T) => Promise<void>,
): Promise<Result> {
  if (!isManualOnly()) throw invisible();
  if (!coordinationRevisionSchema.safeParse(request.revision).success) throw changedViewer();
  const timeout = AbortSignal.timeout(requestTimeoutMs);
  const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
  try {
    const captured = await pass(request, signal, mode, capture);
    signal.throwIfAborted();
    const response = assemble(captured);
    await pass(request, signal, mode, (ctx) => verify(ctx, captured.data), captured);
    signal.throwIfAborted();
    return response;
  } catch (error) {
    if (error instanceof HttpError) throw error.status === 413 ? volumeLimit() : error;
    if (postgresErrorCode(error) === "42501") throw invisible();
    if (isTransientLockContention(error)) throw changedSelection();
    if (signal.aborted || postgresErrorCode(error) === "57014") {
      throw new HttpError(503, "核对中断或超时，请刷新重试或减少选择并分卷导出。");
    }
    // Never hand the HTTP logger SQL, filenames, validation inputs or paths.
    throw new HttpError(503, "暂时无法核对授权或数据来源，请确认来源可用后重试。");
  }
}
