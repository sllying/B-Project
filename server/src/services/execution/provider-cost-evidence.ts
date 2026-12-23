import { z } from "zod";
import { receiptFingerprint } from "../receipt-fingerprint.js";
import { executionCentsSchema } from "./pricing.js";

const id = z.string().uuid().toLowerCase();
const externalId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/);
const invoiceLine = z.strictObject({
  externalInvoiceId: externalId, externalLineId: externalId,
  occurredAt: z.iso.datetime({ precision: 3 }).refine((value) =>
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value),
});
const charge = {
  invocationId: id, costEventId: id,
  provider: z.enum(["openai", "openrouter"]),
  providerRequestId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,249}$/).nullable(),
  currency: z.literal("USD"),
  // The unpriced placeholder in cost_events is not an estimate of zero.
  expectedCents: executionCentsSchema.nullable(),
  paidCents: executionCentsSchema,
};
export const executionBillSchema = z.union([
  z.strictObject({ ...charge, invoiceLineId: id }),
  z.strictObject({ ...charge, invoiceLine }),
]);
export type ExecutionBill = z.infer<typeof executionBillSchema>;

export function executionBillIdentity(companyId: string, operationId: string, bill: ExecutionBill) {
  return {
    idempotencyKey: `execution:bill:${operationId}`,
    receiptHash: receiptFingerprint({ companyId, operationId, bill }),
  };
}

type Attempt = {
  model: string;
  requestId: string | null;
  eventRequestId: string | null;
  costStatus: string;
  costCents: string;
};

// Each operation imports precisely one verified line, even when several
// charges share the same upstream invoice. Keep the original identifiers in
// the protected operation only. Reusing the line for a different account or
// charge conflicts with the original immutable native invoice fingerprint.
export function executionInvoiceReference(
  companyId: string, bill: Extract<ExecutionBill, { invoiceLine: unknown }>,
  account: { connectionId: string; grantId: string },
) {
  const { externalInvoiceId, externalLineId } = bill.invoiceLine;
  const source = receiptFingerprint([companyId, bill.provider, externalInvoiceId, externalLineId]);
  return {
    invoice: `execution:${source}`,
    line: receiptFingerprint([source, account.connectionId, account.grantId]),
  };
}

export function matchesExecutionAttempt(bill: ExecutionBill, attempt: Attempt): boolean {
  if (attempt.requestId !== bill.providerRequestId || attempt.eventRequestId !== bill.providerRequestId) return false;
  if (attempt.costStatus === "unpriced") return bill.expectedCents === null;
  return (attempt.costStatus === "estimated" || attempt.costStatus === "reported")
    && attempt.costCents === bill.expectedCents;
}

type InvoiceEvidence = {
  currency: string;
  biller: string;
  line: {
    id: string;
    status: string;
    matchedEventId: string | null;
    costEventId: string | null;
    providerRequestId: string | null;
    runId: string | null;
    model: string | null;
    kind: string;
    amountCents: string;
  };
};

/** A revision may cite a different amount and invoice, but the original debit
 * must still identify the same unique native decision charge. */
export function matchesExecutionSource(bill: ExecutionBill, attempt: Attempt, evidence: InvoiceEvidence): boolean {
  const { line } = evidence;
  if (evidence.currency !== bill.currency || evidence.biller !== bill.provider
    || line.kind !== "inference" || line.runId !== null
    || (line.status !== "difference" && line.status !== "matched")
    || line.matchedEventId !== bill.costEventId
    || (line.costEventId !== null && line.costEventId !== bill.costEventId)
    || (line.model !== null && line.model !== attempt.model)) return false;

  if (line.providerRequestId !== null && line.providerRequestId !== bill.providerRequestId) return false;
  // With no usable upstream ID, require a direct link on the imported line.
  if (line.providerRequestId === null && line.costEventId === null) return false;

  return matchesExecutionAttempt(bill, attempt);
}

export function matchesExecutionBill(bill: ExecutionBill, attempt: Attempt, evidence: InvoiceEvidence): boolean {
  return (!("invoiceLineId" in bill) || evidence.line.id === bill.invoiceLineId)
    && evidence.line.amountCents === bill.paidCents && matchesExecutionSource(bill, attempt, evidence);
}
