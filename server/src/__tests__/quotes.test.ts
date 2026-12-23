import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { quoteCommandSchema, type QuoteGrant, type QuotePricing } from "@paperclipai/shared";
import { secretSensitiveRouteFamily } from "../middleware/http-log-policy.js";
import {
  assertFinalizable, assertFreshLotEvidence, canCreateQuote, changeQuantity, checkReplay, commandDigest,
  decideLine, isQuoteIssueGuard, lineForChange, markPriced, matchQuoteVersion, publicLine, quoteAccess,
  signed, supplementLine, type Line,
} from "../services/quote-workflow.js";

const now = new Date("2026-01-01T00:00:00Z");
const later = "2026-01-03T00:00:00Z";
const evidence = { source: "原表", version: "1" };
function priced(lineNo: number): Line {
  return {
    id: `00000000-0000-4000-8000-${String(lineNo).padStart(12, "0")}`,
    companyId: "company", quoteId: "quote", lineNo, version: 2, source: evidence,
    sku: `R${String(lineNo).padStart(2, "0")}`, quantity: 1000, unit: "件", status: "priced",
    firstDecision: null, decision: null, requirement: null, responderUserId: null,
    reason: null, correction: null, supplement: null, pricingVersion: 2,
    pricingValidUntil: new Date(later), updatedAt: now,
  };
}
const ref = (line: Line) => ({ lineId: line.id, version: line.version });
const accept = (line: Line) => decideLine(line, { ...ref(line), decision: "accept" }, now);

describe("quote workflow", () => {
  it("keeps all 17 first decisions and blocks acceptance of 13 usable lines", () => {
    const lines = Array.from({ length: 17 }, (_, i) => {
      const row = priced(i + 1);
      const item = { ...ref(row), reason: "核对规格" };
      if ([2, 9].includes(i + 1)) return decideLine(row, { ...item, decision: "return" }, now);
      if ([4, 13].includes(i + 1)) return decideLine(row, {
        ...item, decision: "request", responderUserId: "buyer", requirement: i === 3 ? "model" : "quantity",
      }, now);
      if (i >= 14) return decideLine(row, { ...item, decision: "correct", correction: "更正包装说明" }, now);
      return accept(row);
    });
    assert.equal(lines.filter((line) => line.firstDecision === "accept").length, 10);
    assert.equal(lines.filter((line) => line.firstDecision === "correct").length, 3);
    assert.equal(lines.filter((line) => line.firstDecision === "return").length, 2);
    assert.equal(lines.filter((line) => line.firstDecision === "request").length, 2);
    assert.equal(lines.filter(signed).length, 13);
    assert.throws(() => assertFinalizable(lines, now), { status: 409 });

    const r04 = lines[3];
    const answer = { ...ref(r04), action: "supplement" as const, evidence, value: "M-04" };
    assert.throws(() => supplementLine(r04, answer, "other", now), { status: 404 });
    for (const value of ["收到", "已收到！", "OＫ", "待定", "…"]) {
      assert.throws(() => supplementLine(r04, { ...answer, value }, "buyer", now), { status: 422 });
    }
    const reopened = supplementLine(r04, answer, "buyer", now);
    assert.equal(reopened.status, "pending");
    assert.equal(reopened.firstDecision, "request");
    assert.equal(reopened.pricingVersion, null);
    assert.equal(reopened.decision, null);
    assert.throws(() => accept(reopened), { status: 409 });
    assert.throws(() => supplementLine(reopened, answer, "buyer", now), { status: 409 });
    assert.throws(() => changeQuantity(lines[12], 2000, now), { status: 409 });
    const quantity = supplementLine(lines[12], { ...answer, ...ref(lines[12]), value: "2000" }, "buyer", now);
    assert.equal(quantity.quantity, 1000);
    const changed = changeQuantity(lines[14], 2000, now);
    assert.equal(changed.firstDecision, "correct");
    assert.equal(changed.pricingVersion, null);
    assert.equal(changed.pricingValidUntil, null);
    assert.equal(changed.correction, null);
    assert.equal(changed.status, "pending");
    assert.equal(lines[15].status, "corrected");
    assert.throws(() => accept(changed), { status: 409 });
  });

  it("rejects old terms after a round trip in quantity and permits same-lot corrections", () => {
    const old = { tierEvidence: evidence, freightEvidence: { source: "整票运费", version: "1" } };
    const recent = { tierEvidence: { ...evidence, version: "2" }, freightEvidence: { ...old.freightEvidence, version: "2" } };
    assert.throws(() => assertFreshLotEvidence(old, [old, recent]), { status: 422 });
    assert.throws(() => assertFreshLotEvidence({
      ...recent, freightEvidence: { source: "原表\u200b", version: "１" },
    }, [old]), { status: 422 });
    assert.doesNotThrow(() => assertFreshLotEvidence(recent, [old]));
    const original = accept(priced(1));
    const again = changeQuantity(changeQuantity(original, 2000, now), 1000, now);
    assert.equal(again.pricingVersion, null);
    const terms: QuotePricing = {
      ...recent, quantity: 1000, minimumQuantity: 500, validUntil: later, evidence,
      comparable: true, basis: "restricted", baseCents: 760, packagingCents: 30,
      freightCents: 20000, previousUnitCents: 800, landedUnitCents: 810,
    };
    assert.throws(() => markPriced(original, terms, now), { status: 409 });
    const refreshed = markPriced(again, terms, now);
    assert.equal(refreshed.pricingVersion, refreshed.version);
    assert.equal(accept(refreshed).firstDecision, "accept");
    const contaminated = { ...refreshed, pricing: terms, ...terms };
    assert.deepEqual(publicLine(contaminated), publicLine(refreshed));
  });

  it("requires contiguous decisions with an unexpired price at both signature and finalization", () => {
    const first = accept(priced(1));
    const second = accept(priced(2));
    assert.doesNotThrow(() => assertFinalizable([first, second], now));
    for (const invalid of [[], [first, first], [second], [{ ...first, pricingVersion: null }]]) {
      assert.throws(() => assertFinalizable(invalid, now), { status: 409 });
    }
    assert.throws(() => accept({ ...priced(1), pricingValidUntil: now }), { status: 409 });
    assert.throws(() => assertFinalizable([first], new Date(later)), { status: 409 });
  });

  it("replays the original receipt before version checks and rejects duplicates and stale references", () => {
    const line = priced(1);
    const decision = { ...ref(line), decision: "accept" as const };
    assert.equal(quoteCommandSchema.safeParse({ action: "decide", lines: [decision, decision] }).success, false);
    assert.equal(quoteCommandSchema.safeParse({ action: "decide", lines: [{ ...decision, baseCents: 50 }] }).success, false);
    const input = quoteCommandSchema.parse({ action: "decide", lines: [decision] });
    const hash = commandDigest("quote", 1, input);
    const receipt = { requestHash: hash, id: "receipt", quoteVersion: 2 };
    assert.deepEqual(checkReplay(receipt, hash, 8, 1), { id: "receipt", replayed: true, version: 2 });
    assert.throws(() => checkReplay(receipt, commandDigest("other", 1, input), 8, 1), { status: 409 });
    assert.throws(() => checkReplay(receipt, commandDigest("quote", 2, input), 8, 2), { status: 409 });
    assert.throws(() => checkReplay(undefined, hash, 8, 1), { status: 412 });
    assert.throws(() => lineForChange(new Map(), decision), { status: 422 });
    assert.throws(() => lineForChange(new Map([[line.id, accept(line)]]), decision), { status: 412 });
    assert.equal(matchQuoteVersion('"42"'), 42);
    for (const value of [undefined, "*", "42", '"1","2"', 'W/"1"', '"0"']) {
      assert.throws(() => matchQuoteVersion(value), { status: 422 });
    }
  });

  it("intersects active role and grant, with no creator fallback after revocation", () => {
    const operator = { userId: "sales", role: "operator" };
    const issue = { responsibleUserId: "buyer", assigneeUserId: "sales", createdByUserId: "sales" };
    assert.equal(canCreateQuote(operator, issue), false);
    assert.equal(canCreateQuote(operator, { ...issue, responsibleUserId: "sales" }), true);
    assert.equal(canCreateQuote({ ...operator, role: "owner" }, issue), true);
    const grant: QuoteGrant = { userId: "sales", permissions: ["read", "price"], expiresAt: later };
    const delegated = quoteAccess(operator, "buyer", grant, now);
    assert.equal(delegated.capabilities.price, true);
    assert.equal(delegated.capabilities.grant, false);
    assert.equal(delegated.capabilities.export, false);
    assert.equal(delegated.accessExpiresAt, later);
    assert.equal(quoteAccess({ ...operator, role: "viewer" }, "buyer", grant, now).capabilities.price, false);
    assert.equal(quoteAccess({ ...operator, role: "admin" }, "buyer", undefined, now).capabilities.read, false);
    assert.equal(quoteAccess(operator, "sales", undefined, now).capabilities.price, false);
    assert.equal(quoteAccess(operator, "sales", undefined, now).capabilities.read, true);
    assert.equal(quoteAccess(operator, "sales", { ...grant, permissions: [] }, now).capabilities.read, false);
    assert.equal(quoteAccess(operator, "sales", grant, new Date(later)).capabilities.read, false);
  });

  it("covers rejected quote requests in log policy and recognizes only the native quote issue constraint", () => {
    for (const method of ["GET", "POST", "HEAD", "PATCH"]) {
      for (const suffix of ["", "/", "/id/export", "/id/commands", "?x=private"]) {
        assert.equal(secretSensitiveRouteFamily(method, "https://host.invalid/API/companies/a/QUOTES" + suffix), "quotes");
      }
    }
    assert.equal(secretSensitiveRouteFamily("GET", "/api/companies/a/quotes-other"), null);
    const guard = { code: "23514", constraint_name: "quote_issue_guard" };
    assert.equal(isQuoteIssueGuard({ cause: { cause: guard } }), true);
    assert.equal(isQuoteIssueGuard({ cause: { code: "23514", constraint: "quote_issue_guard" } }), true);
    assert.equal(isQuoteIssueGuard({ ...guard, code: "23503" }), false);
    assert.equal(isQuoteIssueGuard({ ...guard, constraint_name: "different" }), false);
  });
});
