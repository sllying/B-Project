import { describe, expect, it } from "vitest";
import {
  KNOWLEDGE_RULE_LIMITS,
  intersectKnowledgeScopes, knowledgeRuleConflict, normalizeKnowledgeScope, resolveKnowledgeRules,
  type KnowledgeRuleQuery, type KnowledgeRuleScope, type KnowledgeRuleVersion,
} from "../services/knowledge/scope.js";

const jan = "2026-01-01T00:00:00.000Z";
const feb = "2026-02-01T00:00:00.000Z";
const midFeb = "2026-02-15T00:00:00.000Z";
const mar = "2026-03-10T00:00:00.000Z";
const scope: KnowledgeRuleScope = { domain: "d", minQuantity: 1, maxQuantity: 150 };
const query: KnowledgeRuleQuery = { companyId: "c", ruleType: "t", scope, effectiveAt: midFeb, knownAt: mar };

function rule(
  versionId: string, range: Partial<KnowledgeRuleScope> = {}, patch: Partial<KnowledgeRuleVersion> = {},
): KnowledgeRuleVersion {
  return Object.freeze({
    versionId, companyId: query.companyId, ruleType: query.ruleType, authority: 2,
    scope: Object.freeze({ ...scope, ...range }), conclusion: { code: versionId },
    effectiveFrom: jan, effectiveUntil: null, knownFrom: jan, knownUntil: null,
    ...patch,
  });
}

function bands(versions: KnowledgeRuleVersion[], at = query) {
  return resolveKnowledgeRules(versions, at).map(({ scope: s, status, versionIds }) =>
    [s.minQuantity, s.maxQuantity, status, versionIds]);
}

describe("knowledge rule scope and precedence", () => {
  it("normalizes the domain and joins wildcard selectors symmetrically, keeping units case sensitive", () => {
    const a = { ...scope, domain: " Ａ   B ", product: "p", region: null, unit: "mW" };
    const b = { ...scope, domain: "a b", region: "r", customer: "c", minQuantity: 150 };
    const exact = {
      domain: "a b", customer: "c", product: "p", region: "r", unit: "mW", minQuantity: 150, maxQuantity: 150,
    };
    expect(intersectKnowledgeScopes(a, b)).toEqual(exact);
    expect(intersectKnowledgeScopes(b, a)).toEqual(exact);
    for (const key of ["domain", "customer", "product", "region", "unit"] as const) {
      expect(intersectKnowledgeScopes(exact, { ...exact, [key]: "MW" })).toBeNull();
    }
  });

  it("freezes only the closed intersection in either order, independent of recording time and interval length", () => {
    const a = rule("a", { maxQuantity: 100 });
    const b = rule("b", { minQuantity: 80 }, { knownFrom: feb });
    const expected = [
      [1, 79, "applicable", ["a"]],
      [80, 100, "conflict", ["a", "b"]],
      [101, 150, "applicable", ["b"]],
    ];
    expect(bands([a, b])).toEqual(expected);
    expect(bands([b, a])).toEqual(expected);
    expect(bands([a, b], { ...query, scope: { ...scope, minQuantity: 90, maxQuantity: 90 } }))
      .toEqual([[90, 90, "conflict", ["a", "b"]]]);
    expect(knowledgeRuleConflict(a, rule("c", { minQuantity: 101 }))).toBeNull();
    expect(knowledgeRuleConflict(a, rule("c", { minQuantity: 100 }))?.scope)
      .toMatchObject({ minQuantity: 100, maxQuantity: 100 });
  });

  it("uses the original proper subset, with authority before specificity and explicit replacement", () => {
    const general = rule("a");
    const specific = rule("b", { product: "p", minQuantity: 80, maxQuantity: 100 });
    const point = { ...query, scope: { ...scope, product: "p", minQuantity: 90, maxQuantity: 90 } };
    expect(bands([general, specific], point)).toEqual([[90, 90, "applicable", ["b"]]]);
    expect(knowledgeRuleConflict(general, specific)).toBeNull();
    const lower = { ...specific, authority: 1, supersedesVersionId: "a" } as const;
    expect(bands([lower, general], point)).toEqual([[90, 90, "applicable", ["a"]]]);
    const crossing = rule("c", { maxQuantity: 90 });
    expect(bands([specific, crossing], point)).toEqual([[90, 90, "conflict", ["b", "c"]]]);
  });

  it("keeps all other customers and products usable outside a multi-axis conflict", () => {
    const a = rule("a", { customer: "x" });
    const b = rule("b", { product: "y" });
    const versions = [rule("base"), b, a];
    const cells = resolveKnowledgeRules(versions, query);
    expect(cells).toEqual([
      { scope: normalizeKnowledgeScope({ ...scope, customer: "x", product: "y" }),
        status: "conflict", versionIds: ["a", "b"], exclude: {} },
      { scope: normalizeKnowledgeScope({ ...scope, customer: "x" }),
        status: "applicable", versionIds: ["a"], exclude: { product: ["y"] } },
      { scope: normalizeKnowledgeScope({ ...scope, product: "y" }),
        status: "applicable", versionIds: ["b"], exclude: { customer: ["x"] } },
      { scope: normalizeKnowledgeScope(scope),
        status: "applicable", versionIds: ["base"], exclude: { customer: ["x"], product: ["y"] } },
    ]);
    expect(resolveKnowledgeRules([...versions].reverse(), query)).toEqual(cells);
  });

  it("clips a conflict to the query and subtracts a stronger version only where it applies", () => {
    const versions = [
      rule("a", { maxQuantity: 100 }), rule("b", { minQuantity: 80 }),
      rule("c", { minQuantity: 85, maxQuantity: 95 }, { authority: 3 }),
    ];
    expect(bands(versions, { ...query, scope: { ...scope, minQuantity: 83, maxQuantity: 98 } })).toEqual([
      [83, 84, "conflict", ["a", "b"]],
      [85, 95, "applicable", ["c"]],
      [96, 98, "conflict", ["a", "b"]],
    ]);
  });

  it("does not split a fully covered answer along shadowed selectors or quantity boundaries", () => {
    const top = rule("top", {}, { authority: 3 });
    const shadowed = [
      rule("a", { customer: "x", maxQuantity: 100 }),
      rule("b", { product: "y", minQuantity: 80 }),
      rule("c", { region: "r" }),
      rule("d", { unit: "u" }),
    ];
    expect(resolveKnowledgeRules([...shadowed, top], query)).toEqual(resolveKnowledgeRules([top], query));
  });

  it("removes fully replaced cuts but keeps holes between direct same-authority replacements", () => {
    const old = rule("old", { customer: "x", minQuantity: 40, maxQuantity: 120 });
    const left = rule("left", { maxQuantity: 80 }, { supersedesVersionId: "old" });
    const right = rule("right", { minQuantity: 81 }, { supersedesVersionId: "old" });
    expect(resolveKnowledgeRules([right, old, left], query)).toEqual(resolveKnowledgeRules([left, right], query));
    const gap = rule("right", { minQuantity: 82 }, { supersedesVersionId: "old" });
    const at = { ...query, scope: { ...scope, customer: "x", minQuantity: 80, maxQuantity: 82 } };
    expect(bands([gap, old, left], at)).toEqual([
      [80, 80, "applicable", ["left"]], [81, 81, "applicable", ["old"]], [82, 82, "applicable", ["right"]],
    ]);
  });

  it("keeps a retired intermediary's masking local and drops disjoint edges", () => {
    const a = rule("a");
    const b = rule("b", { customer: "x" }, { supersedesVersionId: "a" });
    const c = rule("c", {}, { supersedesVersionId: "b" });
    expect(resolveKnowledgeRules([a, b, c], query)).toEqual([
      { scope: normalizeKnowledgeScope(b.scope), exclude: {}, status: "applicable", versionIds: ["c"] },
      { scope: normalizeKnowledgeScope(scope), exclude: { customer: ["x"] }, status: "conflict", versionIds: ["a", "c"] },
    ]);
    const other = rule("a", { customer: "y" });
    expect(resolveKnowledgeRules([c, other, b], query)).toEqual(resolveKnowledgeRules([c, other], query));
  });

  it("rejects oversized input, cumulative comparisons and wildcard output without returning a prefix", () => {
    const rows = (n: number) => Array.from({ length: n }, (_, i) => rule("row" + i));
    const otherType = { ...query, ruleType: "other" };
    expect(() => resolveKnowledgeRules(rows(KNOWLEDGE_RULE_LIMITS.versions + 1), otherType)).toThrow(/version limit/);
    const manyPeers = [...rows(200), ...Array.from({ length: 64 }, (_, i) => rule("c" + i, { customer: String(i) }))];
    expect(() => resolveKnowledgeRules(manyPeers, query)).toThrow(/work limit/);
    const axes = ["customer", "product", "region", "unit"];
    const grid = axes.flatMap((key) => Array.from({ length: 7 }, (_, i) => rule(key + i, { [key]: String(i) })));
    const full = [...grid, rule("base")];
    expect(resolveKnowledgeRules(full, query)).toHaveLength(4096);
    expect(() => resolveKnowledgeRules([...full, rule("extra", { unit: "extra" })], query)).toThrow(/cell limit/);
  });

  it("bounds labels and nested conclusions without clipping either", () => {
    const id = "a".repeat(KNOWLEDGE_RULE_LIMITS.labelLength);
    let conclusion: KnowledgeRuleVersion["conclusion"] = { value: 1 };
    for (let i = 1; i < KNOWLEDGE_RULE_LIMITS.conclusionDepth; i++) conclusion = { nested: conclusion };
    expect(bands([rule(id, {}, { conclusion })])).toEqual([[1, 150, "applicable", [id]]]);
    expect(() => bands([rule(id + "a")])).toThrow(/label limit/);
    expect(() => bands([rule(id, {}, { conclusion: { nested: conclusion } })])).toThrow(/depth limit/);
  });

  it("partitions a wildcard query into exactly the decisions returned by individual lookups", () => {
    const versions = [
      rule("a", { customer: "x", maxQuantity: 100 }),
      rule("b", { product: "y", minQuantity: 80 }),
      rule("c", { region: "r", unit: "u", maxQuantity: 90 }, { authority: 3 }),
    ];
    const cells = resolveKnowledgeRules(versions, query);
    const keys = ["customer", "product", "region", "unit"] as const;
    const points = [
      ["x", "y", "r", "u"], ["x", "y", "r", "other"], ["x", "y", "other", "u"],
      ["x", "other", "r", "u"], ["other", "y", "r", "u"], ["other", "other", "r", "u"],
      ["x", "other", "other", "u"], ["other", "y", "other", "u"], ["other", "other", "other", "u"],
    ];
    for (const quantity of [79, 80, 90, 91, 100, 101]) {
      for (const [customer, product, region, unit] of points) {
        const point = { ...scope, customer, product, region, unit, minQuantity: quantity, maxQuantity: quantity };
        const covering = cells.filter(({ scope: s, exclude }) =>
          s.minQuantity <= quantity && quantity <= s.maxQuantity &&
          keys.every((key) => s[key] === null ? !exclude[key]?.includes(point[key]) : s[key] === point[key]));
        const exact = resolveKnowledgeRules(versions, { ...query, scope: point });
        expect(covering.map(({ status, versionIds }) => ({ status, versionIds })))
          .toEqual(exact.map(({ status, versionIds }) => ({ status, versionIds })));
      }
    }
  });

  it("keeps quantity gaps empty and includes the largest safe endpoint without rounding", () => {
    const max = Number.MAX_SAFE_INTEGER;
    const a = rule("a", { minQuantity: max - 3, maxQuantity: max - 2 });
    const b = rule("b", { minQuantity: max, maxQuantity: max });
    const at = { ...query, scope: { ...scope, maxQuantity: max } };
    expect(bands([b, a], at)).toEqual([
      [max - 3, max - 2, "applicable", ["a"]],
      [max, max, "applicable", ["b"]],
    ]);
  });

  it("uses structured conclusions, preserving all supporting IDs but no input payload", () => {
    const a = { ...rule("a"), conclusion: { nested: { n: 1, b: true }, codes: ["k"] }, body: "private" };
    const b = { ...rule("b"), conclusion: { codes: ["k"], nested: { b: true, n: 1 } }, source: "private" };
    expect(knowledgeRuleConflict(a, b)).toBeNull();
    expect(resolveKnowledgeRules([b, a], query)).toEqual([{
      scope: normalizeKnowledgeScope(scope), status: "applicable", versionIds: ["a", "b"], exclude: {},
    }]);
    const c = rule("c", {}, { conclusion: { codes: ["k"], nested: { b: true, n: "1" } } });
    expect(bands([c, a, b])).toEqual([[1, 150, "conflict", ["a", "b", "c"]]]);
  });

  it("agrees across JSON round trips but distinguishes array order and rejects non-finite numbers", () => {
    const a = rule("a", {}, { conclusion: { values: [-0, 1, null] } });
    const b = rule("b", {}, { conclusion: { values: [0, 1, null] } });
    const c = rule("c", {}, { conclusion: { values: [1, 0, null] } });
    expect(knowledgeRuleConflict(a, b)).toBeNull();
    expect(knowledgeRuleConflict(a, c)?.versionIds).toEqual(["a", "c"]);
    expect(() => bands([rule("d", {}, { conclusion: { values: [NaN] } })])).toThrow(RangeError);
  });

  it("rejects padded identities and types in either order, preserving answer strings and canonical zero", () => {
    const a = rule("a");
    for (const patch of [{ companyId: " c" }, { versionId: "b " }, { supersedesVersionId: " a" }, { ruleType: " t" }]) {
      const b = rule("b", {}, patch);
      expect(() => knowledgeRuleConflict(a, b)).toThrow(RangeError);
      expect(() => knowledgeRuleConflict(b, a)).toThrow(RangeError);
      expect(() => bands([b])).toThrow(RangeError);
    }
    expect(() => bands([], { ...query, companyId: "c " })).toThrow(RangeError);
    expect(() => bands([], { ...query, ruleType: " t" })).toThrow(RangeError);
    expect(knowledgeRuleConflict(a, rule("b", {}, { conclusion: { code: " a " } }))?.status).toBe("conflict");
    expect(normalizeKnowledgeScope({ ...scope, minQuantity: -0, maxQuantity: -0 }))
      .toMatchObject({ minQuantity: 0, maxQuantity: 0 });
  });
});

describe("business and knowledge time", () => {
  it("replays a late replacement without changing the old decision, January, or uncovered quantities", () => {
    const a = rule("a", { maxQuantity: 100 });
    const b = rule("b", { minQuantity: 80 }, { effectiveFrom: feb, knownFrom: mar, supersedesVersionId: "a" });
    const versions = [b, a];
    const original = [[1, 100, "applicable", ["a"]]];
    expect(bands(versions, { ...query, knownAt: midFeb })).toEqual(original);
    expect(bands(versions, { ...query, effectiveAt: jan })).toEqual(original);
    const revised = [
      [1, 79, "applicable", ["a"]],
      [80, 100, "applicable", ["b"]],
      [101, 150, "applicable", ["b"]],
    ];
    expect(bands(versions, { ...query, effectiveAt: feb })).toEqual(revised);
    expect(bands(versions)).toEqual(revised);
    expect(knowledgeRuleConflict(a, b)).toBeNull();
    expect(bands(versions, { ...query, knownAt: midFeb })).toEqual(original);
  });

  it("replays the original and corrected knowledge windows at the instant a correction is recorded", () => {
    const versions = [
      rule("a", {}, { knownUntil: mar }),
      rule("a", {}, { knownFrom: mar, effectiveUntil: feb }),
      rule("b", {}, { knownFrom: mar, effectiveFrom: feb, supersedesVersionId: "a" }),
    ];
    const previous = { ...query, knownAt: "2026-03-09T23:59:59.999999Z" };
    expect(bands(versions, previous)).toEqual([[1, 150, "applicable", ["a"]]]);
    expect(bands(versions, { ...query, effectiveAt: jan })).toEqual([[1, 150, "applicable", ["a"]]]);
    expect(bands(versions, query)).toEqual([[1, 150, "applicable", ["b"]]]);
    expect(knowledgeRuleConflict(versions[0], versions[1])).toBeNull();
  });

  it("validates the entire active graph before narrowing to one quantity or selector", () => {
    const a = rule("a", { maxQuantity: 50 }, { supersedesVersionId: "b" });
    const b = rule("b", { minQuantity: 51 }, { supersedesVersionId: "c" });
    const c = rule("c", { customer: "y" }, { supersedesVersionId: "a", knownFrom: mar });
    const point = { ...query, scope: { ...scope, customer: "x", minQuantity: 10, maxQuantity: 10 } };
    expect(bands([a, b, c], { ...point, knownAt: midFeb })).toEqual([[10, 10, "applicable", ["a"]]]);
    expect(() => bands([a, b, c], point)).toThrow(/Cyclic/);
    expect(() => knowledgeRuleConflict(a, { ...b, supersedesVersionId: "a" })).toThrow(/Cyclic/);
    const duplicate = rule("a", { minQuantity: 51 });
    expect(() => bands([a, duplicate], point)).toThrow(/Duplicate/);
    expect(() => knowledgeRuleConflict(a, duplicate)).toThrow(/Duplicate/);
  });

  it("includes each lower endpoint, excludes each upper endpoint, and respects sub-millisecond precision", () => {
    const ruleA = rule("a", {}, { effectiveFrom: feb, effectiveUntil: mar, knownFrom: feb, knownUntil: mar });
    const before = "2026-01-31T23:59:59.999999Z";
    const inside = "2026-03-09T23:59:59.999999Z";
    for (const axis of ["effectiveAt", "knownAt"]) {
      const both = { ...query, effectiveAt: feb, knownAt: feb };
      for (const at of [before, mar]) expect(bands([ruleA], { ...both, [axis]: at })).toEqual([]);
      for (const at of [feb, inside]) expect(bands([ruleA], { ...both, [axis]: at })).toHaveLength(1);
    }
    const precise = rule("b", {}, { knownFrom: "2026-02-01T00:00:00.000001Z" });
    expect(bands([precise], { ...query, knownAt: feb })).toEqual([]);
    expect(bands([precise], { ...query, knownAt: precise.knownFrom })).toHaveLength(1);
  });

  it("returns only the common business, knowledge and quantity windows, never adjacent periods", () => {
    const a = rule("a", { maxQuantity: 100 }, { effectiveUntil: mar, knownFrom: feb });
    const b = rule("b", { minQuantity: 80 }, { effectiveFrom: feb, knownUntil: mar });
    expect(knowledgeRuleConflict(a, b)).toEqual({
      status: "conflict", versionIds: ["a", "b"], exclude: {},
      scope: normalizeKnowledgeScope({ ...scope, minQuantity: 80, maxQuantity: 100 }),
      effectiveFrom: feb, effectiveUntil: mar, knownFrom: feb, knownUntil: mar,
    });
    expect(knowledgeRuleConflict(b, a)).toEqual(knowledgeRuleConflict(a, b));
    expect(knowledgeRuleConflict(a, { ...b, effectiveFrom: mar })).toBeNull();
    expect(knowledgeRuleConflict(a, { ...b, knownUntil: feb })).toBeNull();
  });

  it("handles replacement chains locally and rejects cycles instead of selecting by ID", () => {
    const a = rule("a");
    const b = rule("b", {}, { supersedesVersionId: "a" });
    const c = rule("c", {}, { supersedesVersionId: "b" });
    expect(bands([b, c, a])).toEqual([[1, 150, "applicable", ["c"]]]);
    expect(() => bands([b, c, { ...a, supersedesVersionId: "c" }])).toThrow(RangeError);
  });

  it("isolates rule types, rejects company mixing and fails closed on malformed ranges", () => {
    const a = rule("a");
    const other = { ...rule("b"), ruleType: "other" };
    expect(knowledgeRuleConflict(a, other)).toBeNull();
    expect(bands([other])).toEqual([]);
    expect(() => bands([{ ...a, companyId: "other" }])).toThrow(RangeError);
    expect(() => knowledgeRuleConflict(a, { ...other, companyId: "other" })).toThrow(RangeError);
    expect(() => bands([a, a])).toThrow(RangeError);
    expect(() => bands([a], { ...query, knownAt: [mar] as unknown as string })).toThrow(RangeError);
    for (const patch of [{ minQuantity: 1.5 }, { maxQuantity: 0 }, { unit: " " }, { domain: "" }]) {
      expect(() => bands([rule("v", patch)])).toThrow(RangeError);
    }
    for (const patch of [{ effectiveUntil: jan }, { knownUntil: jan }, { effectiveFrom: "2026-02-30T00:00:00Z" },
      { knownFrom: "2026-02-01T01:00:00+01:00" }]) {
      expect(() => bands([{ ...a, ...patch }])).toThrow(RangeError);
    }
  });
});
