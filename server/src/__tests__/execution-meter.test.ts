import { describe, expect, it } from "vitest";
import { DECISION_MODELS, executionCommandSchema } from "@paperclipai/shared";
import { executionPricingSchema, priceExecutionUsage, quoteExecutionRate } from "../services/execution/pricing.js";
import {
  executionBillIdentity, executionBillSchema, executionInvoiceReference, matchesExecutionBill,
} from "../services/execution/provider-cost-evidence.js";

const id = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const route = {
  companyId: id(1), connectionId: id(2), grantId: id(3), provider: "openai", model: DECISION_MODELS.openai.id,
};
const terms = {
  usage: "decision_totals", rounding: "ceil", inputUnitsPerMillion: "500001", outputUnitsPerMillion: "499999",
  estimatedInputTokens: 1, estimatedOutputTokens: 1, maxInputTokens: 4, maxOutputTokens: 3,
};
const rate = {
  ...route, id: id(4), operationId: id(5), version: 3, enabled: true,
  validFrom: new Date(1000), expiresAt: new Date(2000), reconciliationSeconds: 30,
  recipient: "recipient", processingLocation: "region", pricing: terms, maxCostCents: "0.0000001",
};

describe("execution meter", () => {
  it("rounds the entire action once and keeps the USD exposure separate", () => {
    const quote = quoteExecutionRate(rate, route, rate.validFrom);
    expect(quote).toEqual({ estimatedUnits: 1n, maxUnits: 4n, maxCostCents: "0.0000001" });
    expect(priceExecutionUsage(terms, { inputTokens: 1, outputTokens: 1 })).toBe(1n);
    expect(priceExecutionUsage(terms, { inputTokens: 4, outputTokens: 3 })).toBe(quote?.maxUnits);
    expect(priceExecutionUsage(terms, { inputTokens: 1, outputTokens: 0 })).toBe(1n);
  });

  it("preserves units above Number.MAX_SAFE_INTEGER and rejects a bigint overflow", () => {
    const large = {
      ...terms, inputUnitsPerMillion: "9223372036854775806", maxInputTokens: 1_000_000, maxOutputTokens: 1,
    };
    expect(quoteExecutionRate({ ...rate, pricing: large }, route, rate.validFrom)?.maxUnits)
      .toBe(9_223_372_036_854_775_807n);
    expect(executionPricingSchema.safeParse({ ...large, outputUnitsPerMillion: "1000001" }).success).toBe(false);
  });

  it("does not price missing or implausible usage, or trade one bucket's cap for another", () => {
    for (const [inputTokens, outputTokens] of [[null, 1], [1, null], [0, 0], [0, 1], [1, -1], [1.5, 1], [5, 0], [1, 4], [NaN, 1]]) {
      expect(priceExecutionUsage(terms, { inputTokens, outputTokens })).toBeNull();
    }
  });

  it("requires a complete approved tariff for two mutually exclusive native totals", () => {
    for (const changes of [
      { usage: "cached" }, { cachedInputUnitsPerMillion: "1" }, { toolUnits: "1" }, { rounding: "floor" },
      { inputUnitsPerMillion: "0" }, { inputUnitsPerMillion: 1 }, { inputUnitsPerMillion: "0.5" },
      { outputUnitsPerMillion: undefined }, { outputUnitsPerMillion: "01" }, { outputUnitsPerMillion: "bad" },
      { estimatedInputTokens: 5 }, { estimatedOutputTokens: 4 }, { maxInputTokens: 2_147_483_648 },
    ]) {
      expect(quoteExecutionRate({ ...rate, pricing: { ...terms, ...changes } }, route, rate.validFrom)).toBeNull();
    }
  });

  it("fails closed for missing evidence, inactive periods, switched routes or invalid fiat limits", () => {
    for (const changes of [
      { companyId: id(6) }, { grantId: id(6) }, { connectionId: id(6) }, { provider: "openrouter" },
      { model: "changed" }, { enabled: false }, { operationId: null }, { version: 0 }, { recipient: "" },
      { processingLocation: "" }, { reconciliationSeconds: 0 }, { maxCostCents: "0" }, { maxCostCents: 0.1 },
      { maxCostCents: "0.00000001" }, { maxCostCents: "1e2" }, { maxCostCents: "100000000000000000" },
    ]) expect(quoteExecutionRate({ ...rate, ...changes }, route, rate.validFrom)).toBeNull();
    expect(quoteExecutionRate(rate, route, new Date(999))).toBeNull();
    expect(quoteExecutionRate(rate, route, rate.expiresAt)).toBeNull();
    expect(quoteExecutionRate({ ...rate, model: "other" }, { ...route, model: "other" }, rate.validFrom)).toBeNull();
  });
});

const bill = executionBillSchema.parse({
  invocationId: id(10), costEventId: id(11), invoiceLineId: id(12), provider: "openai",
  providerRequestId: "req-1", currency: "USD", expectedCents: "1", paidCents: "1.0000001",
});
const attempt = {
  model: route.model, requestId: "req-1", eventRequestId: "req-1", costStatus: "estimated", costCents: "1.0000000",
};
const evidence = {
  currency: "USD", biller: "openai", line: {
    id: id(12), status: "difference", matchedEventId: bill.costEventId, costEventId: bill.costEventId,
    providerRequestId: "req-1", runId: null, model: route.model, kind: "inference", amountCents: "1.0000001",
  },
};

describe("private provider reconciliation", () => {
  it("accepts exactly one bounded invoice reference and binds the account to a private line", () => {
    if (!("invoiceLineId" in bill)) throw new Error("Missing test invoice");
    const { invoiceLineId, ...charge } = bill;
    const invoiceLine = {
      externalInvoiceId: "private-invoice", externalLineId: "private-line", occurredAt: "2026-03-02T03:04:05.000Z",
    };
    const inline = { ...charge, invoiceLine };
    expect(executionBillSchema.parse(inline)).toEqual(inline);
    expect(executionBillSchema.safeParse(charge).success).toBe(false);
    expect(executionBillSchema.safeParse({ ...inline, invoiceLineId }).success).toBe(false);
    for (const changes of [
      { externalInvoiceId: "" }, { externalLineId: "a".repeat(201) }, { externalLineId: "raw\ntext" },
      { occurredAt: "2026-02-29T00:00:00.000Z" }, { occurredAt: "2026-02-01" }, { raw: "receipt" },
    ]) expect(executionBillSchema.safeParse({ ...charge, invoiceLine: { ...invoiceLine, ...changes } }).success).toBe(false);

    const ref = executionInvoiceReference(route.companyId, inline, route);
    expect(JSON.stringify(ref)).not.toContain("private-");
    expect(executionInvoiceReference(id(16), inline, route).invoice).not.toBe(ref.invoice);
    const other = executionInvoiceReference(route.companyId, { ...inline, costEventId: id(16) }, { ...route, grantId: id(16) });
    expect(other.invoice).toBe(ref.invoice);
    expect(other.line).not.toBe(ref.line);
    const sibling = { ...inline, invoiceLine: { ...invoiceLine, externalLineId: "next" } };
    expect(executionInvoiceReference(route.companyId, sibling, route).invoice).not.toBe(ref.invoice);
  });

  it("binds the reviewed amount, company, invocation and evidence to a canonical replay", () => {
    expect(matchesExecutionBill(bill, attempt, evidence)).toBe(true);
    const identity = executionBillIdentity(route.companyId, id(13), bill);
    expect(executionBillIdentity(route.companyId, id(13), executionBillSchema.parse({ ...bill, expectedCents: "1.0" })))
      .toEqual(identity);
    for (const changes of [
      { invocationId: id(14) }, { invoiceLineId: id(14) }, { costEventId: id(14) }, { paidCents: "2.0000000" },
    ]) {
      const altered = executionBillIdentity(route.companyId, id(13), { ...bill, ...changes });
      expect(altered.idempotencyKey).toBe(identity.idempotencyKey);
      expect(altered.receiptHash).not.toBe(identity.receiptHash);
    }
    expect(executionBillIdentity(id(14), id(13), bill).receiptHash).not.toBe(identity.receiptHash);
  });

  it("rejects ambiguous lines, changed cost snapshots and conflicting identities", () => {
    for (const changes of [
      { id: id(15) }, { status: "ambiguous" }, { matchedEventId: null }, { costEventId: id(15) },
      { model: "other" }, { kind: "fee" }, { providerRequestId: "req-2" }, { amountCents: "1.0000000" }, { runId: id(15) },
    ]) expect(matchesExecutionBill(bill, attempt, { ...evidence, line: { ...evidence.line, ...changes } })).toBe(false);
    expect(matchesExecutionBill(bill, attempt, { ...evidence, currency: "EUR" })).toBe(false);
    expect(matchesExecutionBill(bill, attempt, { ...evidence, biller: "openrouter" })).toBe(false);
    expect(matchesExecutionBill(bill, { ...attempt, eventRequestId: "req-2" }, evidence)).toBe(false);
    expect(matchesExecutionBill(bill, { ...attempt, costCents: "1.0000001" }, evidence)).toBe(false);
  });

  it("requires direct evidence for an interrupted attempt, never treating unknown cost as zero", () => {
    const unknown = { ...attempt, requestId: null, eventRequestId: null, costStatus: "unpriced", costCents: "0.0000000" };
    const reviewed = { ...bill, providerRequestId: null, expectedCents: null };
    const line = { ...evidence.line, providerRequestId: null };
    expect(matchesExecutionBill(reviewed, unknown, { ...evidence, line })).toBe(true);
    expect(matchesExecutionBill({ ...reviewed, expectedCents: "0.0000000" }, unknown, { ...evidence, line })).toBe(false);
    expect(matchesExecutionBill(reviewed, unknown, { ...evidence, line: { ...line, costEventId: null } })).toBe(false);
  });

  it("does not allow board billing commands, plaintext payloads, floating amounts or foreign currencies", () => {
    expect(executionCommandSchema.safeParse({ action: "bill", ...bill }).success).toBe(false);
    for (const changes of [
      { currency: "EUR" }, { paidCents: 1 }, { paidCents: "1.00000001" }, { paidCents: "-1" },
      { providerRequestId: "a\nb" }, { providerRequestId: "a".repeat(251) }, { rawReceipt: {} }, { free: true },
    ]) expect(executionBillSchema.safeParse({ ...bill, ...changes }).success).toBe(false);
  });
});
