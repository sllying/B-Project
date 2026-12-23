import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { QuoteCommand } from "@paperclipai/shared";
import { assertQuotePriceCurrent, calculateQuotePrice } from "../services/quote-pricing.js";

const now = new Date("2026-01-01T00:00:00Z");
const command: Extract<QuoteCommand, { action: "price" }> = {
  action: "price", lineId: "11111111-1111-4111-8111-111111111111", version: 2,
  quantity: 1_000, minimumQuantity: 500, comparable: true,
  baseCents: 760, packagingCents: 30, freightCents: 20_000, previousUnitCents: 800,
  basis: "同规格，含税人民币，按件到仓，验收后付款",
  evidence: { source: "报价函", version: "1" },
  tierEvidence: { source: "阶梯报价", version: "1" },
  freightEvidence: { source: "整票运费确认", version: "1" },
  validUntil: "2026-01-02T08:00:00+08:00",
};

describe("calculateQuotePrice", () => {
  it("prices R15 in fen without copying command metadata into the restricted terms", () => {
    const price = calculateQuotePrice(command, 1_000, null, now);
    assert.equal(price.landedUnitCents, 810);
    assert.equal((price.landedUnitCents - price.previousUnitCents!) * price.quantity, 10_000);
    assert.equal("lineId" in price || "action" in price || "version" in price, false);
    assertQuotePriceCurrent(price, 1_000, now);
  });

  it("rounds only the unit freight share and keeps the original lot charge", () => {
    for (const [quantity, freightCents, expected] of [[2, 1, 791], [3, 1, 790], [3, 2, 791]]) {
      const price = calculateQuotePrice({
        ...command, quantity, freightCents, minimumQuantity: 1, previousUnitCents: null,
        basis: "按套、不含税、预付，报价及运费均已换算为人民币",
      }, quantity, null, now);
      assert.equal(price.landedUnitCents, expected);
      assert.equal(price.freightCents, freightCents);
      assert.equal(price.previousUnitCents, null);
    }
    const max = 1_000_000_000_000;
    const large = calculateQuotePrice({
      ...command, quantity: 2_147_483_647, baseCents: max, packagingCents: max, freightCents: max,
    }, 2_147_483_647, null, now);
    assert.equal(large.landedUnitCents, 2 * max + 466);
  });

  it("rejects unknown quantities, non-comparable terms, invalid amounts and missing evidence", () => {
    assert.throws(() => calculateQuotePrice(command, null, null, now), { status: 422 });
    for (const patch of [
      { quantity: 999 }, { minimumQuantity: 1_001 }, { comparable: false }, { basis: " " }, { basis: "—" },
      { baseCents: 0 }, { packagingCents: 0.1 }, { freightCents: -1 }, { previousUnitCents: 1e13 },
      { evidence: { source: "", version: "1" } }, { tierEvidence: { source: "阶梯价", version: "\u200b" } },
      { freightEvidence: { source: "运费", version: "" } }, { validUntil: "无期限" },
    ]) {
      assert.throws(() => calculateQuotePrice({ ...command, ...patch }, 1_000, null, now), { status: 422 });
    }
  });

  it("requires both new references after a quantity change even if the lot charge stays the same", () => {
    const previous = calculateQuotePrice(command, 1_000, null, now);
    const next = {
      ...command, quantity: 2_000,
      tierEvidence: { ...command.tierEvidence, version: "2" },
      freightEvidence: { ...command.freightEvidence, version: "2" },
    };
    for (const patch of [
      { tierEvidence: command.tierEvidence },
      { freightEvidence: { ...command.freightEvidence, version: " １\u200b " } },
      { freightEvidence: command.freightEvidence, freightCents: 30_000 },
      { freightEvidence: command.tierEvidence, tierEvidence: command.freightEvidence },
    ]) {
      assert.throws(() => calculateQuotePrice({ ...next, ...patch }, 2_000, previous, now), { status: 422 });
    }
    assert.equal(calculateQuotePrice(next, 2_000, previous, now).landedUnitCents, 800);
    assert.equal(calculateQuotePrice({ ...next, freightCents: 30_000 }, 2_000, previous, now).landedUnitCents, 805);
    assert.deepEqual(calculateQuotePrice(command, 1_000, previous, now), previous);
  });

  it("rechecks the selected price against the current quantity, expiry instant and computed amount", () => {
    const price = calculateQuotePrice(command, 1_000, null, now);
    const expiry = new Date("2026-01-02T00:00:00Z");
    assertQuotePriceCurrent(price, 1_000, new Date(expiry.getTime() - 1));
    assert.throws(() => assertQuotePriceCurrent(price, 1_000, expiry), { status: 422 });
    assert.throws(() => assertQuotePriceCurrent(price, 2_000, now), { status: 422 });
    assert.throws(() => assertQuotePriceCurrent(null, 1_000, now), { status: 422 });
    assert.throws(() => assertQuotePriceCurrent({ ...price, landedUnitCents: 799 }, 1_000, now), { status: 422 });
  });
});
