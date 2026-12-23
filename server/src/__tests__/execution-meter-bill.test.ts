import { randomUUID } from "node:crypto";
import { getTableColumns, type Table } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import {
  afterTransactionCommit, billingInvoiceLines, billingInvoices, costAdjustments, costEvents, financeEvents, type Db,
} from "@paperclipai/db";
import { describe, expect, it, vi } from "vitest";
import { logActivity, publishActivity } from "../services/activity-log.js";
import { withAccountingReadSnapshot } from "../services/accounting-transaction.js";
import { billingInvoiceEventKey, billingReconciliationService } from "../services/billing-reconciliation.js";
import { executionBillSchema, reconcileExecutionBill } from "../services/execution/provider-cost.js";
import { executionBillIdentity, executionInvoiceReference } from "../services/execution/provider-cost-evidence.js";

vi.mock("@paperclipai/db", async (original) => ({
  ...await original<typeof import("@paperclipai/db")>(), afterTransactionCommit: vi.fn(),
}));
vi.mock("../services/activity-log.js", () => ({ logActivity: vi.fn(), publishActivity: vi.fn() }));
vi.mock("../services/budget-evaluation-work.js", () => ({ queueBudgetEvaluation: vi.fn() }));
vi.mock("../services/delivery-work-notifications.js", () => ({ DELIVERY_QUEUES: {}, notifyDeliveryWork: vi.fn() }));
vi.mock("../services/accounting-transaction.js", () => ({
  withAccountingReadSnapshot: vi.fn(),
  withOperationAccountingTransaction: (db: Db, _companyId: string, work: (tx: Db, publications: []) => unknown) =>
    work(db, []),
}));

function columns(table: Table, row: object) {
  return Object.keys(getTableColumns(table)).map((field) => Reflect.get(row, field) ?? null);
}

const invoiceLine = {
  externalInvoiceId: "private-invoice", externalLineId: "private-line", occurredAt: "2026-03-02T03:04:05.000Z",
};

// Exercise native invoice matching, the correction writer and actual Drizzle
// statement construction without a database, service, network or credentials.
function setup(inline = false, providerRequestId: string | null = "request-1") {
  vi.clearAllMocks();
  const callbacks: Array<() => void> = [];
  vi.mocked(afterTransactionCommit).mockImplementation(callback => { callbacks.push(callback); });
  const companyId = randomUUID(), operationId = randomUUID(), adjustmentId = randomUUID(), invoiceId = randomUUID();
  const invoiceLineId = randomUUID(), debitId = randomUUID();
  const account = { connectionId: randomUUID(), grantId: randomUUID() };
  const bill = executionBillSchema.parse({
    invocationId: randomUUID(), costEventId: randomUUID(), provider: "openrouter",
    ...(inline ? { invoiceLine } : { invoiceLineId }),
    providerRequestId, currency: "USD", expectedCents: "0.1", paidCents: "0.1234567",
  });
  const ref = "invoiceLine" in bill ? executionInvoiceReference(companyId, bill, account) : null;
  const identity = executionBillIdentity(companyId, operationId, bill);
  const event = {
    id: bill.costEventId, companyId, usageKind: "decision", provider: "typesafe", biller: bill.provider,
    costCents: bill.expectedCents, costStatus: "estimated", providerRequestId: bill.providerRequestId,
    model: "model", idempotencyKey: `decision:${bill.invocationId}`,
  };
  const invoice = {
    id: invoiceId, companyId, currency: bill.currency, biller: bill.provider, externalId: ref?.invoice ?? "original",
    receiptHash: "",
  };
  const line = {
    id: invoiceLineId, companyId, invoiceId, externalId: ref?.line ?? "1", kind: "inference", model: event.model,
    costEventId: event.id, amountCents: bill.paidCents, providerRequestId: inline ? null : bill.providerRequestId,
    occurredAt: invoiceLine.occurredAt,
  };
  const state = {
    approved: true, consumed: false, ambiguous: false, debits: 1, attempts: 1, linked: true,
    currency: bill.currency as string, amount: bill.paidCents, estimated: false, debitInvoiceId: invoiceId,
    legacy: false, failClose: false, recorded: !inline,
    debitLine: line.externalId, debitInvoice: invoice.externalId, badKey: false,
    priorAmount: "0.0250000", priorEvent: event.id,
    startedAt: "2026-03-02T03:04:00.000Z", issuedAt: "2026-03-02T03:05:00.000Z",
  };
  const writes: string[] = [];
  const locks: string[] = [];
  const posted: Array<{ direction: string; amount: string }> = [];
  const revision = (direction: string, amount: string) => ({
    kind: "manual_adjustment", direction, amount, biller: bill.provider as string, currency: bill.currency as string,
    estimated: false, key: `execution:bill:${randomUUID()}`, source: "provider_invoice_adjustment",
    debitId, verifiedLineId: randomUUID() as string | null,
  });
  const revisions: ReturnType<typeof revision>[] = [];
  const db = drizzle(async (sql, params) => {
    if (sql.startsWith("insert") || sql.startsWith("update")) {
      expect(JSON.stringify(params)).not.toMatch(/private-|request-1/);
      if (sql.startsWith('insert into "billing_invoices"')) {
        expect(params).toEqual(expect.arrayContaining([companyId, ref?.invoice, bill.provider, bill.currency, "cost_accounting"]));
        invoice.receiptHash = params.find(value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value));
        writes.push("invoice");
        return { rows: [columns(billingInvoices, invoice)] };
      }
      if (sql.startsWith('insert into "billing_invoice_lines"')) {
        expect(params).toEqual(expect.arrayContaining([companyId, invoiceId, ref?.line, event.id, bill.paidCents]));
        writes.push("line");
        return { rows: [] };
      }
      if (sql.startsWith('insert into "finance_events"')) {
        if (params.includes("manual_adjustment")) {
          expect(params).toEqual(expect.arrayContaining([
            companyId, event.id, identity.idempotencyKey, bill.currency, bill.provider, line.occurredAt, false,
          ]));
          const metadata = params.find(value => typeof value === "string" && value.includes("provider_invoice_adjustment"));
          expect(JSON.parse(metadata)).toEqual({
            source: "provider_invoice_adjustment", debitId, adjustmentId, invoiceId, invoiceLineId,
          });
          const amount = params.find(value => typeof value === "string" && /^\d+\.\d{7}$/.test(value));
          const direction = params.find(value => value === "credit" || value === "debit");
          posted.push({ direction, amount });
          writes.push("difference");
          return { rows: [columns(financeEvents, { id: randomUUID(), companyId, amountCents: amount, direction })] };
        }
        expect(params).toEqual(expect.arrayContaining([
          companyId, event.id, bill.paidCents, "inference_charge", "debit", ref?.invoice, bill.currency, bill.provider,
        ]));
        writes.push("debit");
        state.recorded = true;
        return { rows: [columns(financeEvents, { id: debitId, companyId, amountCents: bill.paidCents })] };
      }
      if (sql.startsWith('insert into "cost_adjustments"')) {
        expect(params).toEqual(expect.arrayContaining([companyId, event.id, line.id, bill.expectedCents, bill.paidCents]));
        if (!params.includes("native-adjust")) {
          expect(params).toEqual(expect.arrayContaining([identity.idempotencyKey, identity.receiptHash]));
        }
        writes.push("correction");
        state.consumed = true;
        return { rows: [columns(costAdjustments, { id: adjustmentId })] };
      }
      if (sql.startsWith('update "cost_events"')) {
        expect(params).toEqual(expect.arrayContaining([bill.paidCents, companyId, event.id, "reported"]));
        writes.push("revalue");
        return { rows: [columns(costEvents, event)] };
      }
      if (sql.startsWith('update "budget_reservations"')) {
        if (state.failClose) throw new Error("SQL error with private-invoice, private-line, request-1");
        expect(params).toEqual(expect.arrayContaining(["settled", companyId, bill.invocationId, "held"]));
        writes.push("close native reserve");
        return { rows: [] };
      }
      throw new Error("Unexpected ledger mutation");
    }
    // Native finance loads one cost event by primary key and then checks companyId.
    if (sql.includes('from "cost_events"') && params.length === 1 && params[0] === event.id) {
      return { rows: [columns(costEvents, event)] };
    }
    if (!params.includes(companyId)) throw new Error("Unscoped read");
    if (sql.includes('"metering"."operations"')) return { rows: state.approved ? [[params[0], state.issuedAt]] : [] };
    if (sql.includes('from "cost_adjustments"')) {
      if (!state.consumed) return { rows: [] };
      if (params.includes(identity.idempotencyKey)) {
        return { rows: [[adjustmentId, event.id, line.id, identity.receiptHash]] };
      }
      return { rows: params.includes(line.id) ? [[adjustmentId]] : [] };
    }
    if (sql.includes('"metering"."effects"')) {
      locks.push("event");
      expect(params).toEqual(expect.arrayContaining([
        bill.invocationId, "execution.card_risk", bill.provider, event.id, event.idempotencyKey,
      ]));
      return { rows: state.linked ? [[event.model, event.providerRequestId, event.providerRequestId,
        event.costStatus, event.costCents, account.connectionId, account.grantId, state.startedAt]] : [] };
    }
    if (sql.includes('from "decision_invocations"')) {
      locks.push("invocation");
      return { rows: [[bill.invocationId]] };
    }
    if (sql.includes('from "budget_reservations"')) {
      locks.push("reservation");
      return { rows: [[randomUUID()]] };
    }
    if (sql.includes('from "cost_events"')) {
      if (sql.includes("for update")) return { rows: [[...columns(costEvents, event), event.costCents]] };
      if (sql.includes("::text")) return { rows: [[event.id, event.costCents, event.costStatus]] };
      if (params.includes(event.providerRequestId)) return { rows: Array(state.attempts).fill([event.id]) };
      return { rows: [columns(costEvents, event)] };
    }
    if (sql.includes('from "billing_invoices"')) {
      if (sql.includes('join "billing_invoice_lines"')) return { rows: state.legacy ? [[invoiceLineId]] : [] };
      if (params.includes(ref?.invoice) && !invoice.receiptHash) return { rows: [] };
      if (state.debitInvoiceId !== invoiceId && params.includes(state.debitInvoiceId)) {
        return { rows: [columns(billingInvoices, { ...invoice, id: state.debitInvoiceId, externalId: "prior" })] };
      }
      return { rows: [columns(billingInvoices, invoice)] };
    }
    if (sql.includes('from "billing_invoice_lines"')) {
      if (sql.includes('join "billing_invoices"')) {
        return { rows: [[...columns(billingInvoiceLines, line), ...columns(billingInvoices, invoice)]] };
      }
      if (sql.includes("for share")) return { rows: [[invoiceId]] };
      if (state.debitInvoiceId !== invoiceId && params.includes(state.debitInvoiceId)) {
        return { rows: [columns(billingInvoiceLines, { ...line, id: randomUUID(), externalId: "prior-line",
          invoiceId: state.debitInvoiceId, amountCents: state.priorAmount, costEventId: state.priorEvent })] };
      }
      return { rows: state.ambiguous
        ? [columns(billingInvoiceLines, line), columns(billingInvoiceLines, { ...line, id: randomUUID(), externalId: "2" })]
        : [columns(billingInvoiceLines, line)] };
    }
    if (sql.includes('from "finance_events"')) {
      if (sql.includes('left join "cost_adjustments"')) {
        expect(params).toEqual(expect.arrayContaining([companyId, event.id, debitId]));
        return { rows: revisions.map(row => Object.values(row)) };
      }
      if (params.includes(identity.idempotencyKey)) return { rows: [] };
      if (!sql.includes("::text")) return { rows: state.recorded ? [[randomUUID()]] : [] };
      return { rows: Array(state.debits).fill([
        bill.provider, state.currency, state.estimated, state.amount, "provider_invoice", state.debitInvoiceId,
        state.debitLine, state.debitInvoice, state.badKey ? "unlinked" : billingInvoiceEventKey(state.debitInvoiceId, state.debitLine), debitId,
      ]) };
    }
    throw new Error("Unexpected read");
  }) as unknown as Db;
  const revise = () => Object.assign(state, {
    recorded: true, debitInvoiceId: randomUUID(), debitLine: "prior-line", debitInvoice: "prior", amount: "0.0250000",
  });
  return { db, bill, state, writes, locks, adjustmentId, companyId, account, callbacks, revise, revision, revisions, posted, line,
    apply: (op = operationId, input = bill) => reconcileExecutionBill(db, companyId, op, input) };
}

describe("execution invoice corrections", () => {
  it("imports a verified line, debits once and publishes only one opaque invalidation after commit", async () => {
    const s = setup(true);
    const result = await s.apply();
    expect(await s.apply()).toEqual(result);
    await expect(s.apply(randomUUID())).rejects.toMatchObject({ status: 409 });
    expect(s.writes).toEqual(["invoice", "line", "debit", "correction", "revalue", "close native reserve"]);
    expect(logActivity).toHaveBeenCalledTimes(3);
    for (const [, input, buffer] of vi.mocked(logActivity).mock.calls) {
      expect(input.actorType).toBe("system");
      expect(JSON.stringify(input)).not.toMatch(/private-|request-1/);
      expect(buffer).toBeInstanceOf(Array);
    }
    expect(publishActivity).not.toHaveBeenCalled();
    expect(s.callbacks).toHaveLength(1);
    s.callbacks[0]();
    expect(publishActivity).toHaveBeenCalledExactlyOnceWith({
      companyId: s.companyId, payload: { action: "accounting.charge_corrected", entityType: "cost_event" }, pluginEvent: null,
    });
  });

  it("leaves all publication to the outer transaction on rollback-only preview or a late failure", async () => {
    const preview = setup(true);
    await preview.apply();
    expect(preview.callbacks).toHaveLength(1);
    expect(publishActivity).not.toHaveBeenCalled();
    const failed = setup(true);
    failed.state.failClose = true;
    await expect(failed.apply()).rejects.toMatchObject({ status: 409, message: "核对依据与原生调用、费用或账单不一致" });
    expect(failed.writes).toEqual(["invoice", "line", "debit", "correction", "revalue"]);
    expect(failed.callbacks).toHaveLength(0);
    expect(publishActivity).not.toHaveBeenCalled();
  });

  it("rejects a conflicting reimport of the same upstream line, including a changed account", async () => {
    const s = setup(true);
    await s.apply();
    const writes = s.writes.slice();
    await expect(s.apply(randomUUID(), { ...s.bill, paidCents: "1.0000000" })).rejects.toMatchObject({ status: 409 });
    s.account.connectionId = randomUUID();
    await expect(s.apply(randomUUID())).rejects.toMatchObject({ status: 409 });
    expect(s.writes).toEqual(writes);
    expect(s.callbacks).toHaveLength(1);
  });

  it.each([
    { approved: false }, { linked: false }, { attempts: 2 }, { legacy: true },
    { issuedAt: "2026-03-02T03:04:04.999Z" }, { startedAt: "2026-03-02T03:04:06.000Z" },
  ])("rejects unverified or previously imported inline evidence before writing %j", async changes => {
    const s = setup(true);
    Object.assign(s.state, changes);
    await expect(s.apply()).rejects.toMatchObject({ status: 409 });
    expect(s.writes).toEqual([]);
    expect(s.callbacks).toHaveLength(0);
    expect(publishActivity).not.toHaveBeenCalled();
  });

  it.each([true, false])("allows a whole second only with the same verified request, inline=%s", async inline => {
    const s = setup(inline);
    s.state.startedAt = "2026-03-02T03:04:05.999Z";
    await s.apply();
    expect(s.writes).toContain("correction");

    const unknown = setup(inline, null);
    unknown.state.startedAt = "2026-03-02T03:04:05.001Z";
    await expect(unknown.apply()).rejects.toMatchObject({ status: 409 });
    expect(unknown.writes).toEqual([]);
    unknown.state.startedAt = invoiceLine.occurredAt;
    await unknown.apply();
    expect(unknown.writes).toContain("correction");
  });

  it("rejects subsecond skew and an imported line missing the upstream identity", async () => {
    const s = setup();
    s.state.startedAt = "2026-03-02T03:04:05.999Z";
    s.line.occurredAt = "2026-03-02T03:04:05.998Z";
    await expect(s.apply()).rejects.toMatchObject({ status: 409 });
    s.line.occurredAt = invoiceLine.occurredAt;
    s.line.providerRequestId = null;
    await expect(s.apply()).rejects.toMatchObject({ status: 409 });
    expect(s.writes).toEqual([]);
  });

  it("imports a revised line and posts just the increase over the original finance debit once", async () => {
    const s = setup(true);
    s.revise();
    const result = await s.apply();
    expect(await s.apply()).toEqual(result);
    expect(s.writes).toEqual(["invoice", "line", "correction", "revalue", "difference", "close native reserve"]);
    expect(s.posted).toEqual([{ direction: "debit", amount: "0.0984567" }]);
    expect(s.callbacks).toHaveLength(1);
    expect(publishActivity).not.toHaveBeenCalled();
    for (const [, input, buffer] of vi.mocked(logActivity).mock.calls) {
      expect(JSON.stringify(input)).not.toMatch(/private-|request-1/);
      expect(buffer).toBeInstanceOf(Array);
    }
  });

  it("uses one native charge and corrects it once without touching a customer allocation or adding a debit", async () => {
    const s = setup();
    const result = await s.apply();
    expect(result).toEqual({ costEventId: s.bill.costEventId, adjustmentId: s.adjustmentId });
    expect(await s.apply()).toEqual(result);
    expect(s.locks).toEqual(["invocation", "reservation", "event"]);
    await expect(s.apply(undefined, { ...s.bill, paidCents: "0.2000000" })).rejects.toMatchObject({ status: 409 });
    await expect(s.apply(randomUUID())).rejects.toMatchObject({ status: 409 });
    expect(s.writes).toEqual(["correction", "revalue", "close native reserve"]);
  });

  it("credits only the decrease after both debit and credit revisions without using the cost estimate", async () => {
    const s = setup();
    s.revise();
    s.revisions.push(s.revision("debit", "0.1100000"), s.revision("credit", "0.0115432"));
    const result = await s.apply();
    expect(await s.apply()).toEqual(result);
    expect(s.posted).toEqual([{ direction: "credit", amount: "0.0000001" }]);
    expect(s.writes).toEqual(["correction", "revalue", "difference", "close native reserve"]);
    expect(s.callbacks).toHaveLength(1);
  });

  it("records the corrected cost without a finance entry when the net invoice amount is unchanged", async () => {
    const s = setup();
    s.revise();
    s.revisions.push(s.revision("debit", "0.0984567"));
    await s.apply();
    expect(s.writes).toEqual(["correction", "revalue", "close native reserve"]);
    expect(s.posted).toEqual([]);
  });

  it("keeps a large credit exact and buffers activity on a failure after the adjustment", async () => {
    const s = setup(true);
    s.revise();
    s.state.priorAmount = s.state.amount = "99999999999999999.9999999";
    s.state.failClose = true;
    await expect(s.apply()).rejects.toMatchObject({ status: 409 });
    expect(s.posted).toEqual([{ direction: "credit", amount: "99999999999999999.8765432" }]);
    expect(s.callbacks).toHaveLength(0);
    expect(publishActivity).not.toHaveBeenCalled();
  });

  it.each([
    { source: "other" }, { kind: "credit_refund" }, { direction: "unknown" }, { currency: "EUR" },
    { estimated: true }, { key: "unrelated" }, { debitId: "unlinked" }, { verifiedLineId: null },
    { direction: "credit", amount: "1.0000000" }, { direction: "debit", amount: "99999999999999999.9999999" },
  ])("rejects an unverified prior adjustment without posting a compensating charge %j", async changes => {
    const s = setup();
    s.revise();
    s.revisions.push(Object.assign(s.revision("debit", "0.1000000"), changes));
    await expect(s.apply()).rejects.toMatchObject({ status: 409 });
    expect(s.writes).toEqual([]);
    expect(s.callbacks).toHaveLength(0);
  });

  it("reviews the invoice in the native adjustment write transaction without a nested read snapshot", async () => {
    const s = setup();
    const result = await billingReconciliationService(s.db).adjust(s.companyId, s.bill.costEventId, {
      idempotencyKey: "native-adjust", expectedCents: "0.1", correctedCents: s.bill.paidCents,
      invoiceLineId: s.line.id, reason: "Verified invoice", pricing: { source: "provider_invoice" },
    }, "operator");
    expect(result.id).toBe(s.adjustmentId);
    expect(withAccountingReadSnapshot).not.toHaveBeenCalled();
    expect(s.writes).toEqual(["correction", "revalue", "close native reserve"]);
  });

  it.each([
    { priorAmount: "0.0200000" }, { priorEvent: "00000000-0000-4000-8000-000000000001" },
    { debitLine: "unknown" }, { debitInvoice: "unrelated" },
  ])("rejects revisions detached from the original invoice or debit %j", async changes => {
    const s = setup();
    s.revise();
    Object.assign(s.state, changes);
    await expect(s.apply()).rejects.toMatchObject({ status: 409 });
    expect(s.writes).toEqual([]);
    expect(s.callbacks).toHaveLength(0);
  });

  it.each([
    { approved: false }, { linked: false }, { ambiguous: true }, { debits: 0 }, { debits: 2 }, { attempts: 2 },
    { estimated: true }, { currency: "EUR" }, { amount: "0.0250000" }, { badKey: true }, { debitLine: "different" },
    { debitInvoice: "different" }, { issuedAt: "2026-03-02T03:04:04.999Z" },
  ])(
    "stops before writing on incomplete or conflicting evidence %j", async (changes) => {
      const s = setup();
      Object.assign(s.state, changes);
      await expect(s.apply()).rejects.toMatchObject({ status: 409 });
      expect(s.writes).toEqual([]);
    },
  );
});
