import { and, eq, isNotNull, ne, sql } from "drizzle-orm";
import {
  afterTransactionCommit, billingInvoiceLines, billingInvoices, budgetReservations, costAdjustments, costEvents, decisionInvocations,
  executionEffects, executionOperations, executionRates, financeEvents, type Db,
} from "@paperclipai/db";
import { centsToUnits, MAX_MONEY_UNITS, unitsToCents } from "@paperclipai/shared";
import { conflict, unprocessable } from "../../errors.js";
import { applyCostCorrectionInTransaction, lockCostCorrectionOwner } from "../accounting-corrections.js";
import { publishActivity, type ActivityPublication } from "../activity-log.js";
import { createFinanceEventInTransaction } from "../finance.js";
import {
  billingInvoiceEventKey, importBillingInvoiceInTransaction, reconcileBillingInvoiceInTransaction,
} from "../billing-reconciliation.js";
import { EXECUTION_DECISION_FEATURE_ID } from "./decision.js";
import {
  executionBillIdentity, executionBillSchema, executionInvoiceReference, matchesExecutionAttempt, matchesExecutionBill,
  matchesExecutionSource, type ExecutionBill,
} from "./provider-cost-evidence.js";

export { executionBillSchema, type ExecutionBill } from "./provider-cost-evidence.js";

const mismatch = () => conflict("核对依据与原生调用、费用或账单不一致");

// Preserve the original invocation and version even after a route change,
// cancellation, failed candidate, expiry, or a customer credit reversal.
async function lockedAttempt(tx: Db, companyId: string, bill: ExecutionBill) {
  await lockCostCorrectionOwner(tx, companyId, bill.costEventId);
  const [reservation] = await tx.select({ id: budgetReservations.id }).from(budgetReservations).where(and(
    eq(budgetReservations.companyId, companyId), eq(budgetReservations.decisionInvocationId, bill.invocationId),
  )).for("update");
  if (!reservation) throw mismatch();
  const i = decisionInvocations, e = executionEffects, r = executionRates, c = costEvents;
  const rows = await tx.select({
    model: i.model, requestId: i.providerRequestId, eventRequestId: c.providerRequestId,
    costStatus: c.costStatus, costCents: sql<string>`${c.costCents}::text`,
    connectionId: i.connectionId, grantId: i.grantId, startedAt: i.startedAt,
  }).from(i)
    .innerJoin(e, and(eq(e.companyId, i.companyId), eq(e.invocationId, i.id)))
    .innerJoin(r, and(eq(r.companyId, e.companyId), eq(r.id, e.rateId),
      eq(r.connectionId, i.connectionId), eq(r.grantId, i.grantId), eq(r.model, i.model), eq(r.provider, i.provider)))
    .innerJoin(c, and(eq(c.companyId, i.companyId), eq(c.id, i.costEventId)))
    .where(and(
      eq(i.companyId, companyId), eq(i.id, bill.invocationId), eq(i.feature, EXECUTION_DECISION_FEATURE_ID),
      eq(i.provider, bill.provider), ne(i.status, "running"),
      isNotNull(e.approvalReceiptId), isNotNull(e.consumeReceiptId), isNotNull(e.consumedAt),
      eq(c.id, bill.costEventId), eq(c.idempotencyKey, `decision:${bill.invocationId}`),
      eq(c.usageKind, "decision"), eq(c.biller, i.provider), eq(c.model, i.model), eq(c.billingType, "metered_api"),
    )).limit(2).for("update", { of: c });
  if (rows.length !== 1 || !matchesExecutionAttempt(bill, rows[0])) throw mismatch();
  if (bill.providerRequestId !== null) {
    // An explicit event ID can disambiguate a native invoice line but must
    // not hide two attempts claiming the same upstream request.
    const candidates = await tx.select({ id: c.id }).from(c).where(and(
      eq(c.companyId, companyId), eq(c.biller, bill.provider), eq(c.providerRequestId, bill.providerRequestId),
    )).limit(2);
    if (candidates.length !== 1 || candidates[0].id !== bill.costEventId) throw mismatch();
  }
  return rows[0];
}

type LockedAttempt = Awaited<ReturnType<typeof lockedAttempt>>;

function validInvoiceTime(at: number, issuedAt: string, attempt: LockedAttempt, requestId: string | null) {
  const start = attempt.startedAt.getTime();
  // Only an exact upstream request can justify dropping the subsecond part
  // of the start time. Never allow clock skew into a different second.
  return at <= Date.parse(issuedAt) && (at >= start
    || (requestId !== null && requestId === attempt.requestId && at === Math.floor(start / 1000) * 1000));
}

async function reviewInvoice(
  tx: Db, companyId: string, bill: ExecutionBill, attempt: LockedAttempt,
  issuedAt: string, publications: ActivityPublication[],
) {
  if ("invoiceLineId" in bill) {
    const [source] = await tx.select({ invoiceId: billingInvoiceLines.invoiceId }).from(billingInvoiceLines)
      .where(and(eq(billingInvoiceLines.companyId, companyId), eq(billingInvoiceLines.id, bill.invoiceLineId))).for("share");
    if (!source) throw mismatch();
    const { invoice, lines } = await reconcileBillingInvoiceInTransaction(tx, companyId, source.invoiceId);
    const line = lines.find((row) => row.id === bill.invoiceLineId);
    if (!line || !validInvoiceTime(line.occurredAt.getTime(), issuedAt, attempt, line.providerRequestId)) throw mismatch();
    return { invoice, line };
  }

  const { externalInvoiceId, externalLineId, occurredAt } = bill.invoiceLine;
  const at = Date.parse(occurredAt);
  if (!validInvoiceTime(at, issuedAt, attempt, bill.providerRequestId)) throw mismatch();
  // A line already imported through the native whole-invoice workflow must
  // be reviewed by its real ID, never re-created under a second fingerprint.
  const [prior] = await tx.select({ id: billingInvoiceLines.id }).from(billingInvoices)
    .innerJoin(billingInvoiceLines, and(eq(billingInvoiceLines.invoiceId, billingInvoices.id),
      eq(billingInvoiceLines.companyId, billingInvoices.companyId)))
    .where(and(eq(billingInvoices.companyId, companyId), eq(billingInvoices.biller, bill.provider),
      eq(billingInvoices.externalId, externalInvoiceId), eq(billingInvoiceLines.externalId, externalLineId)));
  if (prior) throw mismatch();

  const ref = executionInvoiceReference(companyId, bill, attempt);
  // Only opaque source references reach the native invoice, finance records
  // and audit log. The original request ID stays on the validated attempt.
  const imported = await importBillingInvoiceInTransaction(tx, publications, companyId, {
    biller: bill.provider, currency: bill.currency, externalId: ref.invoice,
    lines: [{
      externalId: ref.line, kind: "inference", costEventId: bill.costEventId, model: attempt.model,
      amountCents: bill.paidCents, occurredAt, pricing: { source: "provider_invoice" },
    }],
  }, { actorType: "system", actorId: "cost_accounting" });
  const { invoice, lines } = await reconcileBillingInvoiceInTransaction(tx, companyId, imported.id);
  const [line] = lines;
  if (invoice.externalId !== ref.invoice || lines.length !== 1 || line.externalId !== ref.line
    || line.costEventId !== bill.costEventId || line.model !== attempt.model
    || line.occurredAt.getTime() !== at) throw mismatch();
  return { invoice, line };
}

async function verifyExecutionDebit(
  tx: Db, companyId: string, bill: ExecutionBill, attempt: LockedAttempt,
  reviewed: Awaited<ReturnType<typeof reviewInvoice>>,
) {
  // Native import may have skipped an ambiguous charge, or reused a debit
  // from a previous invoice revision. Never insert a replacement here.
  const f = financeEvents;
  const debits = await tx.select({
    biller: f.biller, currency: f.currency, estimated: f.estimated,
    amount: sql<string>`${f.amountCents}::text`, source: sql<string | null>`${f.metadataJson}->>'source'`,
    invoiceId: sql<string | null>`${f.metadataJson}->>'invoiceId'`,
    externalLineId: sql<string | null>`${f.metadataJson}->>'externalLineId'`,
    externalInvoiceId: f.externalInvoiceId, idempotencyKey: f.idempotencyKey, id: f.id,
  }).from(f).where(and(
    eq(f.companyId, companyId), eq(f.costEventId, bill.costEventId),
    eq(f.eventKind, "inference_charge"), eq(f.direction, "debit"),
    sql`${f.metadataJson}->>'source' is distinct from 'provider_cost_report'`,
  )).limit(2);
  const [debit] = debits;
  if (debits.length !== 1 || debit.biller !== bill.provider || debit.currency !== bill.currency
    || debit.estimated || debit.source !== "provider_invoice" || !debit.invoiceId
    || !debit.externalLineId || !debit.externalInvoiceId
    || debit.idempotencyKey !== billingInvoiceEventKey(debit.invoiceId, debit.externalLineId)) throw mismatch();

  if (debit.invoiceId === reviewed.invoice.id) {
    if (debit.externalInvoiceId !== reviewed.invoice.externalId || debit.externalLineId !== reviewed.line.externalId
      || debit.amount !== bill.paidCents) throw mismatch();
    return debit;
  }
  // An invoice revision can change the charge without posting another debit.
  // Verify the exact original line instead of trusting arbitrary metadata.
  const { invoice, lines } = await reconcileBillingInvoiceInTransaction(tx, companyId, debit.invoiceId);
  const line = lines.find(row => row.externalId === debit.externalLineId);
  if (!line || invoice.externalId !== debit.externalInvoiceId || line.amountCents !== debit.amount
    || !matchesExecutionSource(bill, attempt, { currency: invoice.currency, biller: invoice.biller, line })) throw mismatch();
  return debit;
}

// Finance reports sum signed invoice entries. The cost ledger may still be
// an estimate or have independent corrections, so it cannot be the baseline.
async function invoiceDifference(
  tx: Db, companyId: string, bill: ExecutionBill, debit: { id: string; amount: string },
) {
  const f = financeEvents, a = costAdjustments, l = billingInvoiceLines;
  // Keep unmatched rows visible: an unrelated refund, missing source or
  // conflicting adjustment requires review, never a compensating charge.
  const revisions = await tx.select({
    kind: f.eventKind, direction: f.direction, amount: sql<string>`${f.amountCents}::text`,
    biller: f.biller, currency: f.currency, estimated: f.estimated, key: f.idempotencyKey,
    source: sql<string | null>`${f.metadataJson}->>'source'`,
    debitId: sql<string | null>`${f.metadataJson}->>'debitId'`, verifiedLineId: l.id,
  }).from(f).leftJoin(a, and(
    eq(a.companyId, f.companyId), eq(a.costEventId, f.costEventId), eq(a.idempotencyKey, f.idempotencyKey),
    eq(a.actorId, "cost_accounting"), sql`${a.id}::text = ${f.metadataJson}->>'adjustmentId'`,
  )).leftJoin(l, and(
    eq(l.companyId, a.companyId), eq(l.id, a.invoiceLineId), eq(l.amountCents, a.correctedCents),
    sql`${l.id}::text = ${f.metadataJson}->>'invoiceLineId'`,
    sql`${l.invoiceId}::text = ${f.metadataJson}->>'invoiceId'`,
  )).where(and(
    eq(f.companyId, companyId), eq(f.costEventId, bill.costEventId), ne(f.id, debit.id),
    sql`${f.metadataJson}->>'source' is distinct from 'provider_cost_report'`,
  ));
  let net = centsToUnits(debit.amount);
  for (const row of revisions) {
    const units = centsToUnits(row.amount);
    if (row.kind !== "manual_adjustment" || row.source !== "provider_invoice_adjustment"
      || row.biller !== bill.provider || row.currency !== bill.currency || row.estimated
      || !row.key?.startsWith("execution:bill:") || row.debitId !== debit.id || !row.verifiedLineId
      || units <= 0n || (row.direction !== "debit" && row.direction !== "credit")) throw mismatch();
    net += row.direction === "debit" ? units : -units;
  }
  if (net < 0n || net > MAX_MONEY_UNITS) throw mismatch();
  return centsToUnits(bill.paidCents) - net;
}

/** Private operations CLI only. The caller locks the company and native
 * policies, then records operator evidence on tx. Native invoice import owns
 * the single finance debit. No customer credit operation is reachable here. */
export async function reconcileExecutionBill(
  tx: Db, companyId: string, operationId: string, input: ExecutionBill,
) {
  const parsed = executionBillSchema.safeParse(input);
  if (!parsed.success) throw unprocessable("请核对账单标识、币种和精确金额");
  try {
    return await applyBill(tx, companyId, operationId, parsed.data);
  } catch {
    // Drizzle failures can retain raw SQL parameters and source identifiers.
    // The operator must roll back and check the same operation before retry.
    throw mismatch();
  }
}

async function applyBill(tx: Db, companyId: string, operationId: string, bill: ExecutionBill) {
  const op = executionOperations;
  const [authority] = await tx.select({ id: op.id, issuedAt: sql<string>`${op.details} ->> 'issuedAt'` }).from(op).where(and(
    eq(op.id, operationId), eq(op.companyId, companyId), eq(op.kind, "bill"),
    sql`session_user = 'bproject_migrator' and current_user = session_user`,
    sql`current_setting('bproject.company_id', true) = ${op.companyId}::text`,
    sql`${op.details} ->> 'source' = 'provider_invoice' and ${op.details} ->> 'purpose' = 'card_risk'`,
    sql`${op.details} -> 'bill' = ${JSON.stringify(bill)}::jsonb`,
  )).for("share");
  if (!authority) throw mismatch();

  const identity = executionBillIdentity(companyId, authority.id, bill);
  const [existing] = await tx.select({
    id: costAdjustments.id, costEventId: costAdjustments.costEventId, invoiceLineId: costAdjustments.invoiceLineId,
    receiptHash: costAdjustments.receiptHash,
  }).from(costAdjustments).where(and(
    eq(costAdjustments.companyId, companyId), eq(costAdjustments.idempotencyKey, identity.idempotencyKey),
  ));
  if (existing) {
    if (existing.receiptHash !== identity.receiptHash || existing.costEventId !== bill.costEventId
      || !existing.invoiceLineId || ("invoiceLineId" in bill && existing.invoiceLineId !== bill.invoiceLineId)) throw mismatch();
    return { costEventId: existing.costEventId, adjustmentId: existing.id };
  }

  const attempt = await lockedAttempt(tx, companyId, bill);
  const publications: ActivityPublication[] = [];
  const { invoice, line } = await reviewInvoice(tx, companyId, bill, attempt, authority.issuedAt, publications);
  if (!matchesExecutionBill(bill, attempt, { currency: invoice.currency, biller: invoice.biller, line })) {
    throw mismatch();
  }

  const [used] = await tx.select({ id: costAdjustments.id }).from(costAdjustments).where(and(
    eq(costAdjustments.companyId, companyId), eq(costAdjustments.invoiceLineId, line.id),
  ));
  if (used) throw mismatch();

  const debit = await verifyExecutionDebit(tx, companyId, bill, attempt, { invoice, line });
  const difference = await invoiceDifference(tx, companyId, bill, debit);

  const adjustment = await applyCostCorrectionInTransaction(tx, publications, {
    companyId, eventId: bill.costEventId, ...identity, invoiceLineId: line.id,
    expectedCents: attempt.costCents, correctedCents: bill.paidCents,
    reason: "Verified provider invoice", pricing: { source: "provider_invoice" }, actorId: "cost_accounting",
  });
  if (difference !== 0n) {
    // Report the invoice revision under its own date. A credit here reduces
    // the verified invoice amount without claiming a cash refund.
    await createFinanceEventInTransaction(tx, publications, companyId, {
      idempotencyKey: identity.idempotencyKey, biller: bill.provider, costEventId: bill.costEventId,
      eventKind: "manual_adjustment", direction: difference > 0n ? "debit" : "credit",
      amountCents: unitsToCents(difference > 0n ? difference : -difference), currency: bill.currency,
      occurredAt: line.occurredAt, estimated: false, description: "Verified provider invoice adjustment",
      metadataJson: {
        source: "provider_invoice_adjustment", debitId: debit.id, adjustmentId: adjustment.id,
        invoiceId: invoice.id, invoiceLineId: line.id,
      },
    }, { actorType: "system", actorId: "cost_accounting" });
  }
  await tx.update(budgetReservations).set({ state: "settled", settledAt: new Date() }).where(and(
    eq(budgetReservations.companyId, companyId), eq(budgetReservations.decisionInvocationId, bill.invocationId),
    eq(budgetReservations.state, "held"),
  ));
  // createDb drops this callback on savepoint rollback, preview rollback or
  // failed commit. Discard detailed publications and send one invalidation.
  afterTransactionCommit(() => publishActivity({
    companyId, payload: { action: "accounting.charge_corrected", entityType: "cost_event" }, pluginEvent: null,
  }));
  return { costEventId: bill.costEventId, adjustmentId: adjustment.id };
}
