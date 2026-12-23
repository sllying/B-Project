import { and, eq, sql } from "drizzle-orm";
import { authSessions, type Db } from "@paperclipai/db";
import { HttpError } from "../errors.js";
import { isManualOnly } from "./agent-invokability.js";
import type { Principal, QuoteTx } from "./quote-access.js";
import { invisible } from "./quote-workflow.js";
import { isTransientLockContention, postgresErrorCode } from "./transient-lock-contention.js";

export const needsPricing = Symbol("retry with pricing role");

async function setQuoteContext(tx: QuoteTx, actor: Principal, pricing: boolean) {
  const [context] = await tx.execute<{ role: string; safe: boolean }>(sql`
    select set_config('bproject.company_id', ${actor.companyId}, true),
      set_config('bproject.user_id', ${actor.userId}, true),
      ${!pricing && isManualOnly() ? sql`set_config('bproject.session_id', ${actor.sessionId}, true),` : sql.empty()}
      set_config('lock_timeout', '5s', true),
      current_user as role, not (rolsuper or rolbypassrls) as safe
    from pg_roles where rolname = current_user
  `);
  if (!context?.safe || context.role !== (pricing ? "bproject_pricing" : "bproject_app")) {
    throw new Error("Quote database role unavailable");
  }
}

// The app role alone can check the original session. Include the contract in
// the same read on both sides of any lock waits. Never send it to pricing.
async function assertSession(appTx: QuoteTx, actor: Principal, lock = false): Promise<Date | null> {
  const manual = isManualOnly();
  const query = appTx.select({
    id: authSessions.id,
    ...(manual ? { window: sql<string | null>`(
      select case
        when state = 'active' then 'active'
        when state = 'read_only' and read_only_until > clock_timestamp()
          then floor(extract(epoch from read_only_until) * 1000)::text
      end from continuity.status(${actor.companyId}::uuid)
    )` } : {}),
  }).from(authSessions).where(and(
    eq(authSessions.id, actor.sessionId), eq(authSessions.userId, actor.userId),
    sql`${authSessions.expiresAt} > clock_timestamp()`,
  ));
  const [session] = await (lock ? query.for("share") : query).catch((error) => {
    if (!manual || isTransientLockContention(error)) throw error;
    if (postgresErrorCode(error) === "42501") throw invisible();
    // A failed check can follow an earlier commit. A 404 would discard its retry key.
    throw new HttpError(503, "暂时无法核对会话");
  });
  if (!session) throw invisible();
  if (!manual || session.window === "active") return null;
  if (!session.window || !/^\d+$/.test(session.window)) throw invisible();
  const end = new Date(Number(session.window));
  if (!Number.isFinite(end.getTime())) throw invisible();
  return end;
}

export function withQuoteSession<T>(
  db: Db, pricingDb: () => Db, actor: Principal,
  operation: (tx: QuoteTx, pricing: boolean, readOnlyUntil: Date | null) => Promise<T>,
  allowReadOnly = false,
): Promise<T> {
  return db.transaction(async (appTx) => {
    await setQuoteContext(appTx, actor, false);
    const deadline = await assertSession(appTx, actor, true);
    if (deadline && !allowReadOnly) throw invisible();
    async function revalidate() {
      const current = await assertSession(appTx, actor);
      if (current?.getTime() !== deadline?.getTime()) throw invisible();
    }
    try {
      // Drizzle uses a savepoint on this same connection. Rolling back to it
      // releases business locks before retrying, preserving the session lock.
      const result = await appTx.transaction((tx) => operation(tx, false, deadline));
      await revalidate();
      return result;
    } catch (error) {
      if (error !== needsPricing) throw error;
      if (deadline) throw invisible();
    }

    return pricingDb().transaction(async (pricingTx) => {
      await setQuoteContext(pricingTx, actor, true);
      await revalidate();
      const result = await operation(pricingTx, true, null);
      // Expiry after a lock wait must still abort the pricing transaction.
      // Only the ordinary connection can read the Better Auth session.
      await revalidate();
      return result;
    });
  });
}
