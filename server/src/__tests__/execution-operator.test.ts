import { createHash, randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/pg-proxy";
import type { Db } from "@paperclipai/db";
import { DECISION_MODELS } from "@paperclipai/shared";
import { describe, expect, it, vi } from "vitest";
import { operate } from "../services/execution/operator.js";
import { parseOperatorLine, previewOperation } from "../services/execution/operator-input.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const issuedAt = "2026-01-01T00:00:00.000Z";
const expiresAt = "2026-01-31T00:00:00.000Z";
const common = {
  schemaVersion: 1, operationId: randomUUID(), companyId: randomUUID(),
  issuerUserId: "test-issuer", ownerUserId: "test-owner", purpose: "card_risk",
  issuedAt, expiresAt, evidenceHash: hash("evidence"), ownerApprovalHash: hash("approval"),
};
const units = "9007199254740993";
const reverse = { ...common, kind: "reverse", source: "correction", reverse: { settleLedgerId: randomUUID(), units } };
const release = { version: 1, enabled: true, validFrom: issuedAt, expiresAt };
const entitlement = {
  entitlementKey: "included", source: "subscription", cancellationPolicy: "expire_at_end",
  validFrom: issuedAt, expiresAt, issuedUnits: units,
};
const subscription = {
  ...release, plan: "test", periodKey: "test-cycle", memberLimit: 1, agentLimit: 0, riskLimitCents: "0.0000001",
  departmentByUserId: {}, terms: {
    currency: "USD", paymentPeriodKey: "test-payment", fees: [{ item: "subscription", amountMinor: "1" }],
    grants: [entitlement],
  },
};
const subscribe = { ...common, kind: "subscribe", source: "contract", subscription };
const parse = (input: unknown) => parseOperatorLine(JSON.stringify(input));

describe("private operator records", () => {
  it("binds the external record bytes and the normalized parameters separately", () => {
    const line = JSON.stringify(reverse);
    expect(parseOperatorLine(line).approvedHash).toBe(hash(line));
    const reordered = { source: "correction", ...Object.fromEntries(Object.entries(reverse).reverse()) };
    expect(parse(reordered).payloadHash).toBe(parse(reverse).payloadHash);
    expect(parse(reordered).approvedHash).not.toBe(hash(line));
    expect(() => parseOperatorLine(line.replace("{", '{"kind":"rate",'))).toThrow();
    expect(() => parseOperatorLine(" " + line)).toThrow();
    expect(() => parseOperatorLine(line.replace('"schemaVersion":1', '"schemaVersion":1.0'))).toThrow();
  });

  it("rejects extra authority, free form fields, same-party signatures and ambiguous periods", () => {
    for (const patch of [
      { ownerUserId: common.issuerUserId }, { ownerUserId: "local-board" }, { issuerUserId: "system" },
      { ownerApprovalHash: common.evidenceHash }, { evidenceHash: "" }, { purpose: "other" },
      { source: "contract" }, { expiresAt: issuedAt }, { issuedAt: "2026-02-29T00:00:00.000Z" },
      { admin: true }, { free: true }, { message: "notes" }, { approval: true },
    ]) expect(() => parse({ ...reverse, ...patch })).toThrow();
    for (const value of ["0", "01", "-1", "1.5", "1e2", "9223372036854775808", 11]) {
      expect(() => parse({ ...reverse, reverse: { ...reverse.reverse, units: value } })).toThrow();
    }
    const grant = { ...entitlement, periodKey: "period", subscriptionId: randomUUID() };
    expect(parse({ ...common, kind: "grant", source: "entitlement", grant }).input).toMatchObject({ grant });
  });

  it("demands bounded explicit fees, periods and entitlements", () => {
    const terms = subscription.terms;
    for (const changed of [{ ...terms, fees: [] }, { ...terms, grants: [entitlement, entitlement] },
      { ...terms, grants: [{ ...entitlement, validFrom: expiresAt }] }, { ...terms, grants: undefined }]) {
      expect(() => parse({ ...subscribe, subscription: { ...subscription, terms: changed } })).toThrow();
    }
    const rate = {
      ...release, provider: "openai", model: DECISION_MODELS.openai.id, recipient: "openai", processingLocation: "us",
      connectionId: randomUUID(), grantId: randomUUID(), reconciliationSeconds: 30, maxCostCents: "0.0000001",
      pricing: { usage: "decision_totals", rounding: "ceil", inputUnitsPerMillion: "1", outputUnitsPerMillion: "1",
        estimatedInputTokens: 1, estimatedOutputTokens: 1, maxInputTokens: 2, maxOutputTokens: 2 },
    };
    const tariff = { ...common, kind: "rate", source: "tariff", rate };
    expect(parse(tariff).input).toMatchObject({ rate });
    for (const patch of [{ model: "custom" }, { maxCostCents: "0" }, { maxCostCents: "0.00000001" },
      { pricing: { ...rate.pricing, inputUnitsPerMillion: "0" } }, { processingLocation: "https://invalid" }]) {
      expect(() => parse({ ...tariff, rate: { ...rate, ...patch } })).toThrow();
    }
  });

  it("shows exact amounts without echoing user IDs, mapping or request identifiers", () => {
    const bill = { invocationId: randomUUID(), costEventId: randomUUID(), invoiceLineId: randomUUID(),
      provider: "openai", providerRequestId: "private-reference", currency: "USD", expectedCents: null, paidCents: "0.12" };
    const view = JSON.stringify(previewOperation(parse({ ...common, kind: "bill", source: "provider_invoice", bill }).input));
    expect(view).toContain("0.1200000");
    expect(view).not.toContain(bill.providerRequestId);
    expect(view).not.toContain(common.issuerUserId);
    expect(view).not.toContain(common.ownerUserId);
    const target = randomUUID();
    const mapped = { ...subscription, departmentByUserId: { [common.ownerUserId]: target } };
    expect(JSON.stringify(previewOperation(parse({ ...subscribe, subscription: mapped }).input))).not.toContain(target);
    expect(JSON.stringify(previewOperation(parse(reverse).input))).toContain(units);
  });

  it("accepts exactly one verified invoice reference and never echoes external identifiers", () => {
    const invoiceLine = { externalInvoiceId: "private-invoice", externalLineId: "private-line", occurredAt: issuedAt };
    const bill = { invocationId: randomUUID(), costEventId: randomUUID(), invoiceLine,
      provider: "openai", providerRequestId: null, currency: "USD", expectedCents: "0.1", paidCents: "0.12" };
    const record = { ...common, kind: "bill", source: "provider_invoice", bill };
    const view = JSON.stringify(previewOperation(parse(record).input));
    expect(view).not.toContain(invoiceLine.externalInvoiceId);
    expect(view).not.toContain(invoiceLine.externalLineId);
    expect(view).toContain(bill.costEventId);
    for (const patch of [{ invoiceLineId: randomUUID() }, { invoiceLine: undefined },
      { invoiceLine: { ...invoiceLine, occurredAt: expiresAt } },
      { invoiceLine: { ...invoiceLine, externalInvoiceId: "not an identifier" } }]) {
      expect(() => parse({ ...record, bill: { ...bill, ...patch } })).toThrow();
    }
  });
});

// Exercise the real Drizzle builders and confirmation sequencing without
// opening a database. PG permissions, triggers and transaction isolation are
// covered separately by the migration checks.
function fixture() {
  const state = { allowed: true, valid: true, members: 1, writes: 0, commits: 0, checks: 0, receipt: "", active: false };
  let loseConfirmation = false;
  const proxy = drizzle(async statement => {
    if (statement.includes("as authorized")) return { rows: [{ authorized: state.allowed }] };
    if (statement.includes("select status from")) return { rows: [{ status: "active" }] };
    if (statement.includes("as generation") && statement.includes("instance_user_roles")) {
      return { rows: [{ current: true, role: "issuer", generation: "owner" }] };
    }
    if (statement.includes("as valid")) return { rows: [{ valid: state.valid }] };
    if (statement.includes("metering.seats")) return { rows: [{ member_count: state.members, agent_count: 0 }] };
    if (statement.includes("metering.batch_expiry")) {
      return { rows: [{ availableUnits: "0", heldUnits: "0", expiredUnits: "0" }] };
    }
    if (statement.includes("select enabled")) return { rows: [{ enabled: true }] };
    if (statement.includes('insert into "metering"."operations"')) {
      state.writes++;
      return { rows: [[common.operationId]] };
    }
    if (statement.includes('from "metering"."operations"') && statement.includes('"payload_hash"')) {
      return { rows: state.receipt ? [[state.receipt, "subscribe", common.evidenceHash]] : [] };
    }
    return { rows: [] };
  });
  const db = {
    async transaction(work: (tx: typeof proxy) => Promise<unknown>, options: { accessMode?: string }) {
      if (options.accessMode === "read only") state.checks++;
      state.active = true;
      try {
        const result = await work(proxy);
        state.commits++;
        if (result === "committed" && loseConfirmation) throw new Error("lost response");
        return result;
      } finally { state.active = false; }
    },
  } as unknown as Db;
  return { db, state, line: JSON.stringify(subscribe), dropResponse() { loseConfirmation = true; } };
}

describe("private operation boundary", () => {
  it("requires a fresh challenge and the separately approved digest after rollback", async () => {
    const { db, state, line } = fixture();
    const result = await operate(db, line, async (summary, challenge) => {
      expect(state).toMatchObject({ active: false, writes: 1, commits: 0 });
      expect(summary).not.toContain(hash(line));
      expect(summary).toContain(units);
      return "APPLY " + challenge + " " + hash(line);
    });
    expect(result).toBe("committed");
    expect(state).toMatchObject({ writes: 2, commits: 1 });
  });

  it("never commits a different approval, changed preview, expired authority or unauthorized session", async () => {
    for (const mode of ["session", "wrong", "expired", "changed"]) {
      const { db, state, line } = fixture();
      if (mode === "session") state.allowed = false;
      const confirm = vi.fn(async (_summary: string, nonce: string) => {
        if (mode === "expired") state.valid = false;
        if (mode === "changed") state.members++;
        return "APPLY " + nonce + " " + hash(mode === "wrong" ? "other" : line);
      });
      await expect(operate(db, line, confirm)).rejects.toThrow();
      expect(state.commits).toBe(0);
      if (mode === "session") expect(confirm).not.toHaveBeenCalled();
    }
  });

  it("checks missing, matching and conflicting receipts without a new effect or confirmation", async () => {
    const { db, state, line } = fixture();
    expect(await operate(db, line)).toBe("missing");
    state.receipt = parseOperatorLine(line).payloadHash;
    expect(await operate(db, line)).toBe("replayed");
    const confirm = vi.fn(async () => "");
    expect(await operate(db, line, confirm)).toBe("replayed");
    state.receipt = hash("conflict");
    await expect(operate(db, line)).rejects.toThrow();
    expect(state).toMatchObject({ checks: 3, writes: 0 });
    expect(confirm).not.toHaveBeenCalled();
  });

  it("does not automatically resubmit an uncertain commit or accept a replacement key", async () => {
    const { db, state, line, dropResponse } = fixture();
    dropResponse();
    const confirm = vi.fn(async (_summary: string, nonce: string) => "APPLY " + nonce + " " + hash(line));
    await expect(operate(db, line, confirm)).rejects.toThrow("lost response");
    expect(state).toMatchObject({ writes: 2, commits: 1 });
    state.receipt = parseOperatorLine(line).payloadHash;
    expect(await operate(db, line)).toBe("replayed");
    const alternate = JSON.stringify({ ...subscribe, operationId: randomUUID() });
    await expect(operate(db, alternate, confirm)).rejects.toThrow("conflict");
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(state.writes).toBe(2);
  });
});
