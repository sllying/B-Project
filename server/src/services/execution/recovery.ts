import { and, eq, sql } from "drizzle-orm";
import { budgetReservations, companies, decisionInvocations, type Db } from "@paperclipai/db";

type Due = { companyId: string; effectId: string; invocationId: string };
type AccountingWork = { pending: boolean; nextRunAt: number | null };
const recoveryBatchSize = 25;

// Probe once per worker. A server starting against the preceding schema must
// not bind an absent relation/function, queue retries or start a second timer.
async function installed(db: Db) {
  const [row] = await db.execute<{ ready: boolean | null }>(sql`
    select case when has_schema_privilege(to_regnamespace('metering'), 'USAGE') then
      to_regclass('metering.effects') is not null
      and has_function_privilege(to_regprocedure('metering.recovery_due(integer)'), 'EXECUTE')
      and has_function_privilege(to_regprocedure('metering.next_recovery()'), 'EXECUTE')
      and has_function_privilege(to_regprocedure('metering.recover(uuid,uuid,uuid)'), 'EXECUTE')
    else false end as ready
  `);
  return row?.ready === true;
}

// Match decision settlement's lock order. No user impersonation, provider
// dispatch, native cost correction or customer charge is part of recovery.
async function recoverOne(db: Db, { companyId, effectId, invocationId }: Due) {
  // Keep the paid execution dependencies off the ordinary startup path.
  const { withOperationAccountingTransaction } = await import("../accounting-transaction.js");
  const { lockExecutionPolicies } = await import("./decision-admission.js");
  const { EXECUTION_DECISION_FEATURE_ID } = await import("./decision.js");
  return withOperationAccountingTransaction(db, companyId, async tx => {
    // Bound contention before even the first company lock. On timeout the
    // transaction rolls back and the shared worker can service other tenants.
    await tx.execute(sql`select set_config('lock_timeout', '250ms', true),
      set_config('statement_timeout', '5s', true)`);
    const [company] = await tx.select({ id: companies.id }).from(companies)
      .where(eq(companies.id, companyId)).for("no key update");
    if (!company) return false;
    const identity = and(eq(decisionInvocations.companyId, companyId), eq(decisionInvocations.id, invocationId),
      eq(decisionInvocations.feature, EXECUTION_DECISION_FEATURE_ID));
    const project = { projectId: decisionInvocations.projectId };
    const [scope] = await tx.select(project).from(decisionInvocations).where(identity);
    if (!scope) return false;
    await lockExecutionPolicies(tx, companyId, scope.projectId);
    const [locked] = await tx.select(project).from(decisionInvocations).where(identity).for("update");
    if (!locked || locked.projectId !== scope.projectId) return false;
    const [reservation] = await tx.select({ id: budgetReservations.id }).from(budgetReservations).where(and(
      eq(budgetReservations.companyId, companyId), eq(budgetReservations.decisionInvocationId, invocationId),
    )).for("update");
    if (!reservation) return false;

    // The scan is only a hint. The restricted function rechecks this exact
    // hold, the native receipt and the disclosed deadline under lock. A late
    // result or another worker may already have closed the original allocation.
    const [result] = await tx.execute<{ changed: boolean }>(sql`
      select metering.recover(${companyId}::uuid, ${effectId}::uuid, ${invocationId}::uuid) as changed
    `);
    if (typeof result?.changed !== "boolean") throw new Error("Missing recovery result");
    return result.changed;
  }, { isolationLevel: "read committed" });
}

/** Startup and the existing transactional accounting signals cover admission
 * and settlement. Once the native invocation stops running, its 120s deadline
 * disappears. Keep the outstanding customer hold on the same delivery queue. */
export function createExecutionRecovery(db: Db) {
  let enabled: boolean | undefined;
  let deadline: number | null = null;
  let checkNextPage = false;
  return {
    async run(signal: AbortSignal) {
      if (signal.aborted) return;
      try {
        enabled ??= await installed(db);
        if (!enabled || signal.aborted) return;
        const due = await db.execute<Due>(sql`
          select company_id as "companyId", effect_id as "effectId", invocation_id as "invocationId"
          from metering.recovery_due(${recoveryBatchSize}::integer)
        `);
        let failed = false;
        let progressed = false;
        for (const item of due) {
          if (signal.aborted) return;
          try {
            if (await recoverOne(db, item)) progressed = true;
          } catch {
            // Still process the rest of the page before the coordinator retries.
            failed = true;
          }
        }
        if (signal.aborted) return;
        if (failed) throw new Error("Unresolved holds");
        // Use the database clock, including sub-millisecond deadlines. A
        // relative delay avoids early wakes when the host clocks differ.
        const [next] = await db.execute<{ delayMs: number | null }>(sql`
          select ceil(extract(epoch from (metering.next_recovery() - clock_timestamp())) * 1000)::float8 as "delayMs"
        `);
        if (!next || (next.delayMs !== null && !Number.isFinite(next.delayMs))) throw new Error("Invalid deadline");
        deadline = next.delayMs === null ? null : Date.now() + next.delayMs;
        // Failed or interrupted calls can need work before the earliest
        // expiry. Let the coordinator pace one more page only after progress.
        checkNextPage = due.length === recoveryBatchSize && progressed;
      } catch {
        // The shared delivery error logger must not receive SQL parameters
        // or details of the private receipt. Retry from durable state only.
        throw new Error("Execution hold recovery remains pending");
      }
    },
    includeDeadline(work: AccountingWork): AccountingWork {
      if (deadline === null) return work;
      // Another page, a stale scan or a concurrently changed row can leave
      // past-due work. Use the coordinator's retry delay, never a hot loop.
      if (deadline <= Date.now()) return { ...work, pending: true };
      return {
        pending: work.pending || checkNextPage,
        nextRunAt: work.nextRunAt === null ? deadline : Math.min(deadline, work.nextRunAt),
      };
    },
  };
}
