import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import { and, eq, gt, isNotNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  authSessions, budgetPolicies, connectionGrantMembers, connectionGrants, decisionInvocations,
  executionEffects, toolConnections, type Db,
} from "@paperclipai/db";
import { centsToUnits, type DecisionRequest } from "@paperclipai/shared";
import { forbidden } from "../../errors.js";
import { budgetPoliciesForRun } from "../budgets.js";
import { withOperationAccountingTransaction } from "../accounting-transaction.js";
import { postgresErrorCode } from "../transient-lock-contention.js";
import { activeMember, databaseTime, lockIssue, type QuoteTx } from "../quote-access.js";
import { expectedRejection } from "./action-policy.js";
import {
  cardDecisionRequest, executionEnabled, type ExecutionDecisionContext, type ExecutionDecisionOptions, type ExecutionDecisionRoute,
} from "./decision.js";

/** Unrelated native callers keep their original isolation. Card writers
 * serialize on the company row and need fresh reads after a lock wait.
 * The native contention logger must never get SQL containing private inputs. */
export function withDecisionAccounting<T>(
  db: Db, companyId: string, controlled: boolean, work: Parameters<typeof withOperationAccountingTransaction<T>>[2],
) {
  if (!controlled) return withOperationAccountingTransaction(db, companyId, work);
  return withOperationAccountingTransaction(db, companyId, async (tx, publications) => {
    try { return await work(tx, publications); }
    catch (error) {
      const code = postgresErrorCode(error);
      if (code) throw Object.assign(new Error("Card accounting did not complete"), { code });
      throw error;
    }
  }, { isolationLevel: "read committed" });
}

// Use the same strict privacy predicate as P1, including its non-logging
// denial path. The coordination hook will also lock the quote and P2 card.
export async function executionIssue(db: Db, context: ExecutionDecisionContext) {
  const tx = db as unknown as QuoteTx;
  const member = await activeMember(tx, context);
  return lockIssue(tx, context.companyId, member, context.issueId, false);
}

export function executionTime(db: Db) {
  return databaseTime(db as unknown as QuoteTx);
}

export async function lockExecutionPolicies(tx: Db, companyId: string, projectId: string | null) {
  await tx.select({ id: budgetPolicies.id }).from(budgetPolicies).where(and(
    eq(budgetPolicies.companyId, companyId), budgetPoliciesForRun(companyId, null, projectId),
  )).orderBy(budgetPolicies.id).for("update");
}

// Freeze the grant before selecting its current audience. FOR UPDATE also
// fences creation of the first restricted audience through its foreign key.
export async function lockExecutionConnection(tx: Db, companyId: string, connectionId: string, grantId: string) {
  await tx.select({ id: connectionGrants.id }).from(connectionGrants).where(and(
    eq(connectionGrants.companyId, companyId), eq(connectionGrants.id, grantId),
    eq(connectionGrants.connectionId, connectionId),
  )).for("update");
  await tx.select({ id: toolConnections.id }).from(toolConnections).where(and(
    eq(toolConnections.companyId, companyId), eq(toolConnections.id, connectionId),
  )).for("share");
  await tx.select({ id: connectionGrantMembers.id }).from(connectionGrantMembers).where(and(
    eq(connectionGrantMembers.companyId, companyId), eq(connectionGrantMembers.grantId, grantId),
  )).orderBy(connectionGrantMembers.id).for("share");
}

type Permit = Pick<ExecutionDecisionRoute, "provider" | "model"> & { current(): boolean };
const permits = new WeakMap<DecisionRequest, Permit>();
const payer = alias(authSessions, "payer");

// Only this marker can turn a rolled-back admission into an explicit refusal.
// An identical HTTP status from commit, settlement or recovery proves nothing.
export class CardAdmissionRejected extends Error {}

/** A callback alone is never authorization. Re-read the actual hold through
 * the caller's transaction-local RLS context. Its deferred constraints run
 * before the provider receives the exact request object, after commit. */
export async function admitCardDecision(
  tx: Db, context: ExecutionDecisionContext, options: ExecutionDecisionOptions,
  invocationId: string, route: ExecutionDecisionRoute, request: DecisionRequest,
) {
  try { await options.admit(tx, { invocationId, route }); }
  catch (error) {
    if (expectedRejection(error)) throw new CardAdmissionRejected();
    throw error;
  }
  // Both signatures were checked and locked by the P2 hook. Match the exact
  // payer revision again, without projecting either session identifier.
  const observedAt = performance.now();
  const [effect] = await tx.select({
    preview: executionEffects.preview, expiresAt: executionEffects.expiresAt, reconcileBy: executionEffects.reconcileBy,
    maxCostCents: executionEffects.maxCostCents,
    remainingMs: sql<number>`floor(extract(epoch from (least(
      ${executionEffects.expiresAt}, ${executionEffects.reconcileBy}, ${authSessions.expiresAt}, ${payer.expiresAt},
      ${decisionInvocations.startedAt} + interval '120 seconds'
    ) - clock_timestamp())) * 1000)::float8`,
  }).from(executionEffects).innerJoin(decisionInvocations, and(
    eq(decisionInvocations.companyId, executionEffects.companyId), eq(decisionInvocations.id, executionEffects.invocationId),
    eq(decisionInvocations.status, "running"),
  )).innerJoin(authSessions, and(
    eq(authSessions.userId, executionEffects.userId), eq(authSessions.id, sql`current_setting('bproject.session_id', true)`),
  )).innerJoin(payer, and(
    eq(payer.userId, executionEffects.approverUserId),
    sql`encode(sha256(convert_to('["coordination",' || to_json(${executionEffects.companyId})::text || ',' ||
      to_json(${payer.userId})::text || ',' || to_json(${payer.id})::text || ',' ||
      to_json(${executionEffects.approverGeneration})::text || ']', 'UTF8')), 'hex') = ${executionEffects.approverRevision}`,
  )).where(and(
    eq(executionEffects.companyId, context.companyId), eq(executionEffects.issueId, context.issueId),
    eq(executionEffects.userId, context.userId), eq(executionEffects.invocationId, invocationId),
    isNotNull(executionEffects.approvalReceiptId), isNotNull(executionEffects.consumeReceiptId),
    eq(executionEffects.status, "running"), eq(executionEffects.settlement, "held"),
    gt(executionEffects.maxUnits, 0n), isNotNull(executionEffects.reconcileBy),
  ));
  if (!effect?.reconcileBy || !executionEnabled() || effect.expiresAt.getTime() !== options.expiresAt.getTime()
    || centsToUnits(effect.maxCostCents) !== centsToUnits(options.maxCostCents)
    || effect.preview.provider !== route.provider || effect.preview.model !== route.model
    || !isDeepStrictEqual(cardDecisionRequest(effect.preview.input), request)) throw forbidden();
  if (!Number.isSafeInteger(effect.remainingMs) || effect.remainingMs <= 0) throw new CardAdmissionRejected();
  // Start the monotonic timer before the query, conservatively charging the
  // full round trip, commit and SDK preparation against the database lease.
  const deadline = observedAt + effect.remainingMs;
  let issued = false;
  return (timeoutMs: number) => {
    const now = performance.now();
    const ms = Math.min(timeoutMs, Math.floor(deadline - now));
    if (issued || ms <= 0 || !executionEnabled()) return 0;
    issued = true;
    permits.set(request, { provider: route.provider, model: route.model, current: () => performance.now() < now + ms });
    return ms;
  };
}

// Not serializable, never passed to a route and never reusable by a retry.
export function takeCardPermit(request: DecisionRequest, provider: string, model: string) {
  const permit = permits.get(request);
  permits.delete(request);
  return permit?.provider === provider && permit.model === model ? permit : undefined;
}
