import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { Quote, QuoteLine } from "@paperclipai/shared";
import { buildQuoteCsv } from "../services/quote-export.js";

const now = new Date("2026-01-01T00:00:00Z");
const line: QuoteLine = {
  id: "11111111-1111-4111-8111-111111111111", lineNo: 1, version: 5,
  sku: "型号一", quantity: 800, unit: "套", source: { source: "原表 A3", version: "2" },
  status: "corrected", firstDecision: "request", decision: "correct",
  reason: "规格变更", correction: "更正型号", requirement: null, responderUserId: null,
  supplement: { value: "M10", evidence: { source: "图纸", version: "3" } },
  pricingValidUntil: "2026-02-01T00:00:00Z",
};
const quote: Quote = {
  id: "22222222-2222-4222-8222-222222222222", companyId: "33333333-3333-4333-8333-333333333333",
  issueId: "44444444-4444-4444-8444-444444444444", version: 6, status: "open", customer: "客户",
  lineCount: 1, acceptedCount: 1, lines: [line], createdAt: now.toISOString(), updatedAt: now.toISOString(),
  finalizedAt: null, finalizedByUserId: null, accessExpiresAt: "2026-01-02T00:00:00Z",
  capabilities: {
    read: true, export: true, price: false, grant: false,
    decide: false, quantity: false, supplement: false, finalize: false,
  },
};

describe("buildQuoteCsv", () => {
  it("exports the current version in source order without conflating first and current decisions", () => {
    const pending: QuoteLine = {
      ...line, id: "55555555-5555-4555-8555-555555555555", lineNo: 2, sku: "型号二", quantity: null,
      source: { source: "原表 A4", version: "2" }, status: "pending", firstDecision: null, decision: null,
      reason: null, correction: null, supplement: null, pricingValidUntil: null,
    };
    const lines = [pending, line];
    const csv = buildQuoteCsv({ ...quote, lineCount: 2, lines }, now);
    const rows = csv.split("\r\n");
    assert.equal(rows[0],
      "\uFEFF询价单ID,单据版本,单据状态,客户,行号,明细ID,行版本,需求来源,来源版本,SKU,数量,单位," +
      "行状态,首次决定,当前决定,原因,修正内容,待补项,补件内容,补件来源,补件版本,原品号");
    assert.ok(rows[1].includes(",6,处理中,客户,1," + line.id + ",5,原表 A3,2,型号一,800,套,修正采用,待补件,修正采用,"));
    assert.ok(rows[1].endsWith("规格变更,更正型号,,M10,图纸,3,"));
    assert.ok(rows[2].includes("原表 A4,2,型号二,,套,待核价,"));
    assert.deepEqual(rows.slice(3), [""]);
    assert.equal(lines[0], pending);
  });

  it("appends only the original SKU from the demand source and leaves legacy rows blank", () => {
    const [, legacy] = buildQuoteCsv(quote, now).split("\r\n");
    assert.equal(legacy.split(",")[21], "");
    for (const owner of [false, true]) {
      const csv = buildQuoteCsv({
        ...quote,
        capabilities: { ...quote.capabilities, grant: owner, price: owner },
        accessExpiresAt: owner ? null : quote.accessExpiresAt,
        get grants(): never { throw new Error("export must not read grants"); },
        lines: [{
          ...line, source: { ...line.source, originalSku: "A-0007" },
          get pricing(): never { throw new Error("export must not read pricing"); },
        }],
      }, now);
      assert.equal(csv.split("\r\n")[1], legacy + "A-0007");
    }
  });

  it("never serializes restricted prices, evidence or grants even from an enriched projection", () => {
    const evidence = { source: "受限供应商", version: "受限版本" };
    const enriched: Quote = {
      ...quote,
      grants: [{ userId: "受限授权人", permissions: ["read"], expiresAt: quote.accessExpiresAt }],
      lines: [{
        ...line,
        pricing: {
          baseCents: 54321, packagingCents: 19, freightCents: 16000, previousUnitCents: 54000,
          quantity: 800, minimumQuantity: 100, landedUnitCents: 54360, comparable: true,
          basis: "受限成本口径", validUntil: line.pricingValidUntil!, evidence, tierEvidence: evidence, freightEvidence: evidence,
        },
      }],
    };
    const expected = buildQuoteCsv(quote, now);
    assert.equal(buildQuoteCsv(enriched, now), expected);
    assert.equal(buildQuoteCsv({ ...enriched, capabilities: { ...quote.capabilities, price: true } }, now), expected);
  });

  it("keeps spreadsheet formulas inert and escapes separators, quotes and newlines", () => {
    for (const prefix of ["=", "+", "-", "@", " \uFEFF=", "\u200b＠", "＝", "＋", "－"]) {
      const csv = buildQuoteCsv({ ...quote, customer: prefix + "SUM(A1)" }, now);
      assert.ok(csv.includes(",'" + prefix + "SUM(A1),"));
    }
    const csv = buildQuoteCsv({
      ...quote,
      lines: [{
        ...line, sku: '=SUM(1,2)"', reason: "一\r\n二", correction: "\t@x", unit: "套;=1",
        source: { ...line.source, originalSku: "\u200b＝SUM(1,2)" },
      }],
    }, now);
    assert.ok(csv.includes('"\'=SUM(1,2)"""'));
    assert.ok(csv.includes('"一\r\n二","\'\t@x"'));
    assert.ok(csv.includes('"套;=1"'));
    assert.ok(csv.endsWith(',"\'\u200b＝SUM(1,2)"\r\n'));
  });

  it("allows only the owner to export without an expiry even when export is set", () => {
    const noExpiry = { ...quote, accessExpiresAt: null };
    assert.throws(() => buildQuoteCsv(noExpiry, now), { status: 404 });
    const owner = { ...noExpiry, capabilities: { ...quote.capabilities, grant: true } };
    assert.equal(buildQuoteCsv(owner, now), buildQuoteCsv(quote, now));
  });

  it("fails closed on expired or missing export access and incomplete or duplicate lines", () => {
    for (const permissions of [{ read: false }, { export: false }]) {
      const capabilities = { ...quote.capabilities, ...permissions };
      assert.throws(() => buildQuoteCsv({ ...quote, capabilities }, now), { status: 404 });
    }
    assert.throws(() => buildQuoteCsv(quote, new Date(quote.accessExpiresAt!)), { status: 404 });
    assert.throws(() => buildQuoteCsv({ ...quote, lineCount: 2 }, now), { status: 422 });
    for (const second of [{ ...line, id: quote.issueId }, { ...line, lineNo: 2 }, { ...line, lineNo: 3 }]) {
      assert.throws(() => buildQuoteCsv({ ...quote, lineCount: 2, lines: [line, second] }, now), { status: 422 });
    }
  });
});
