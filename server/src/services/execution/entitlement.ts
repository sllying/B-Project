import { and, asc, desc, eq, gt, min, sql } from "drizzle-orm";
import { executionSubscriptions as terms } from "@paperclipai/db";
import type { ExecutionSubscription } from "@paperclipai/shared";
import { conflict } from "../../errors.js";
import { databaseTime, type QuoteTx } from "../quote-access.js";
import { entitlementBlockers, entitlementStatus } from "./budget-policy.js";

// Pick the greatest started version, even if it is suspended or has expired.
// Only when no version has started can we show the next scheduled term.
// The directory mapping and operator evidence never belong on the board.
export async function readEntitlement(tx: QuoteTx, companyId: string) {
  const now = await databaseTime(tx);
  const started = sql`${terms.validFrom} <= ${now.toISOString()}::timestamptz`;
  const [term] = await tx.select({
    id: terms.id, version: terms.version, plan: terms.plan, enabled: terms.enabled,
    memberLimit: terms.memberLimit, agentLimit: terms.agentLimit,
    validFrom: terms.validFrom, expiresAt: terms.expiresAt,
  }).from(terms).where(eq(terms.companyId, companyId)).orderBy(
    desc(started), desc(sql`case when ${started} then ${terms.version} end`),
    asc(terms.validFrom), desc(terms.version),
  ).limit(1);
  if (!term) return { subscription: null, id: null, until: null, blockers: entitlementBlockers(null, now) };

  // Same database definition used by native seat mutations, with no joins
  // to bindings, sessions, machines or other one-to-many relationships.
  const [seats] = await tx.execute<{ member_count: number; agent_count: number }>(sql`
    select member_count, agent_count from metering.seats(${companyId}::uuid)
  `);
  if (!seats || ![seats.member_count, seats.agent_count].every(n => Number.isInteger(n) && n >= 0)) {
    throw conflict("暂时无法核对企业名额");
  }
  const counts = { memberCount: seats.member_count, agentCount: seats.agent_count };
  const status = entitlementStatus(term, now);
  const subscription: ExecutionSubscription = {
    version: term.version, plan: term.plan, status, ...counts,
    memberLimit: term.memberLimit, agentLimit: term.agentLimit,
    validFrom: term.validFrom.toISOString(), expiresAt: term.expiresAt.toISOString(),
  };
  const blockers = entitlementBlockers({ ...term, ...counts }, now);
  if (status !== "active") return { subscription, id: null, until: null, blockers };

  // A known replacement or disablement cuts short any proposed authorization.
  const [replacement] = await tx.select({ startsAt: min(terms.validFrom) }).from(terms)
    .where(and(eq(terms.companyId, companyId), gt(terms.version, term.version)));
  const next = replacement?.startsAt;
  const until = next && next < term.expiresAt ? next : term.expiresAt;
  return { subscription, id: term.id, until, blockers };
}
