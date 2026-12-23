import { createHash } from "node:crypto";
import { z } from "zod";
import { DECISION_MODELS, executionUnitsSchema } from "@paperclipai/shared";
import { receiptFingerprint } from "../receipt-fingerprint.js";
import { executionCentsSchema, executionPricingSchema } from "./pricing.js";
import { executionBillSchema } from "./provider-cost-evidence.js";

// Private operator records only. Evidence and owner approval are references to
// verified records held outside Paperclip. Never paste the documents themselves.
const uuid = z.uuid().lowercase();
const human = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,254}$/)
  .refine(id => !["local-board", "board", "system", "constructor", "prototype"].includes(id));
const proof = z.string().regex(/^[0-9a-f]{64}$/).refine(value => !/^([a-f0-9])\1+$/.test(value));
const key = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const instant = z.iso.datetime({ precision: 3 }).refine(value =>
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
const positive = executionUnitsSchema.refine(value => value !== "0");
const risk = executionCentsSchema.refine(value => value !== "0.0000000");
const count = z.int().min(0).max(2147483647);
const window = { validFrom: instant, expiresAt: instant };
const release = { ...window, version: count.positive(), enabled: z.boolean() };

const entitlement = z.strictObject({
  entitlementKey: key, source: z.enum(["subscription", "purchase", "compensation"]),
  cancellationPolicy: z.enum(["expire_at_end", "forfeit_on_cancel"]),
  ...window, issuedUnits: positive,
});
const grant = entitlement.extend({ subscriptionId: uuid, periodKey: key }).refine(g => g.validFrom < g.expiresAt);

// The payment cycle is independent of the credit issuance cycle (periodKey).
// No implicit free lines, sales prices derived from provider cost or default grants.
const terms = z.strictObject({
  paymentPeriodKey: key, currency: z.string().regex(/^[A-Z]{3}$/),
  fees: z.array(z.strictObject({
    item: z.enum(["subscription", "seats", "agents", "credits", "service"]),
    amountMinor: positive,
  })).min(1).max(5),
  grants: z.array(entitlement).max(64),
}).refine(t => new Set(t.fees.map(f => f.item)).size === t.fees.length
  && new Set(t.grants.map(g => g.entitlementKey)).size === t.grants.length);

const subscription = z.strictObject({
  ...release, plan: key, periodKey: key, terms, memberLimit: count, agentLimit: count,
  riskLimitCents: risk, departmentByUserId: z.record(human, uuid),
}).refine(s => s.validFrom < s.expiresAt && (!s.enabled || s.memberLimit > 0)
  && s.terms.grants.every(g => g.validFrom >= s.validFrom && g.validFrom < g.expiresAt && g.expiresAt <= s.expiresAt));

const rate = z.strictObject({
  ...release, connectionId: uuid, grantId: uuid, provider: z.enum(["openai", "openrouter"]),
  model: z.string(), recipient: key, processingLocation: key, reconciliationSeconds: count.positive(),
  pricing: executionPricingSchema, maxCostCents: risk,
}).refine(r => r.validFrom < r.expiresAt && r.model === DECISION_MODELS[r.provider].id);

const common = {
  schemaVersion: z.literal(1), operationId: uuid, companyId: uuid, issuerUserId: human, ownerUserId: human,
  issuedAt: instant, expiresAt: instant, evidenceHash: proof, ownerApprovalHash: proof, purpose: z.literal("card_risk"),
};
export const operatorInputSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...common, kind: z.literal("subscribe"), source: z.literal("contract"), subscription }),
  z.strictObject({ ...common, kind: z.literal("rate"), source: z.literal("tariff"), rate }),
  z.strictObject({ ...common, kind: z.literal("grant"), source: z.literal("entitlement"), grant }),
  z.strictObject({
    ...common, kind: z.literal("reverse"), source: z.literal("correction"),
    reverse: z.strictObject({ settleLedgerId: uuid, units: positive }),
  }),
  z.strictObject({ ...common, kind: z.literal("bill"), source: z.literal("provider_invoice"), bill: executionBillSchema }),
]).refine(c => c.ownerUserId !== c.issuerUserId && c.issuedAt < c.expiresAt && c.evidenceHash !== c.ownerApprovalHash
  && (c.kind !== "bill" || !("invoiceLine" in c.bill) || c.bill.invoiceLine.occurredAt <= c.issuedAt));
export type OperatorInput = z.infer<typeof operatorInputSchema>;

export const operatorLineLimit = 65536;
export function parseOperatorLine(line: string) {
  if (Buffer.byteLength(line) > operatorLineLimit) throw new Error("input");
  const raw: unknown = JSON.parse(line);
  // Only compact JSON. This also rejects duplicate keys, rounded numeric
  // literals and alternate string escapes before any database operation.
  if (JSON.stringify(raw) !== line) throw new Error("input");
  const input = operatorInputSchema.parse(raw);
  return {
    input, payloadHash: receiptFingerprint(input),
    approvedHash: createHash("sha256").update(line, "utf8").digest("hex"),
  };
}

export function previewOperation(c: OperatorInput) {
  // Only constrained keys, references, enumerations, dates and exact amounts.
  // Never echo raw input, user identifiers, department mapping or provider request ID.
  const base = {
    companyId: c.companyId, operationId: c.operationId, kind: c.kind, source: c.source, purpose: c.purpose,
    issuedAt: c.issuedAt, expiresAt: c.expiresAt, evidenceHash: c.evidenceHash, ownerApprovalHash: c.ownerApprovalHash,
    issuerDigest: receiptFingerprint(c.issuerUserId), ownerDigest: receiptFingerprint(c.ownerUserId),
  };
  switch (c.kind) {
    case "subscribe": {
      const { departmentByUserId, ...limits } = c.subscription;
      return { ...base, riskCurrency: "USD", subscription: limits, mappedMembers: Object.keys(departmentByUserId).length,
        mappingDigest: receiptFingerprint(departmentByUserId) };
    }
    case "rate": return { ...base, riskCurrency: "USD", rate: c.rate };
    case "grant": return { ...base, grant: c.grant };
    case "reverse": return { ...base, reverse: c.reverse };
    case "bill": {
      const { invocationId, costEventId, providerRequestId, provider, currency, expectedCents, paidCents } = c.bill;
      const source = "invoiceLine" in c.bill
        ? { occurredAt: c.bill.invoiceLine.occurredAt, lineDigest: receiptFingerprint(c.bill.invoiceLine) }
        : { invoiceLineId: c.bill.invoiceLineId };
      return { ...base, bill: { invocationId, costEventId, provider, currency, expectedCents, paidCents, ...source },
        requestDigest: providerRequestId === null ? null : receiptFingerprint(providerRequestId) };
    }
  }
}
