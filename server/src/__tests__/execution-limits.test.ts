import { describe, expect, it } from "vitest";
import {
  budgetChangeBlocked, budgetLevel, capacityBlockers, currentAttribution, entitlementBlockers,
  entitlementStatus, executionBudgetScopes, projectBudget, remainingUnits, visibleBudgets,
} from "../services/execution/budget-policy.js";
import { seatHandoffs } from "../services/execution/seat-policy.js";

describe("execution entitlement", () => {
  const start = new Date("2026-04-01T00:00:00.000Z");
  const end = new Date("2026-05-01T00:00:00.000Z");
  const term = {
    enabled: true, validFrom: start, expiresAt: end, memberLimit: 30, agentLimit: 8,
    memberCount: 30, agentCount: 8,
  };

  it("uses a half-open term and gives no paid authority for a gap or suspension", () => {
    expect(entitlementBlockers(null, start)).toEqual(["subscription"]);
    expect(entitlementStatus(term, new Date(+start - 1))).toBe("scheduled");
    expect(entitlementStatus(term, start)).toBe("active");
    expect(entitlementStatus(term, new Date(+end - 1))).toBe("active");
    expect(entitlementStatus(term, end)).toBe("expired");
    expect(entitlementBlockers(term, end)).toEqual(["subscription"]);
    expect(entitlementStatus({ ...term, enabled: false }, start)).toBe("suspended");
    expect(entitlementBlockers({ ...term, enabled: false }, start)).toEqual(["subscription"]);
    expect(entitlementBlockers(term, new Date(NaN))).toEqual(["subscription"]);
  });

  it("keeps the existing seats at capacity, and blocks an excess in either dimension", () => {
    expect(entitlementBlockers(term, start)).toEqual([]);
    expect(entitlementBlockers({ ...term, memberLimit: 29 }, start)).toEqual(["seats"]);
    expect(entitlementBlockers({ ...term, agentLimit: 7 }, start)).toEqual(["seats"]);
    expect(entitlementBlockers({ ...term, agentCount: 0, agentLimit: 0 }, start)).toEqual([]);
  });

  it("rejects stale approvals, missing attributions and reactivated accounts", () => {
    expect(currentAttribution("current", "current", "current")).toBe(true);
    expect(currentAttribution("current", "former", "current")).toBe(false);
    expect(currentAttribution("current", "current", "former")).toBe(false);
    expect(currentAttribution("current", "current", null)).toBe(false);
    expect(currentAttribution(undefined, null, null)).toBe(false);
  });

  it("counts a member or resident once across repeated work and keeps the two identity spaces separate", () => {
    const work = seatHandoffs();
    const first = { id: "shared", name: "One" };
    const second = { id: "other", name: "Two" };
    work.track("shared", "other", "other");
    work.track("shared", "no-longer-active", null);
    expect(work.project("agent", [first, first])).toEqual([{ ...first, kind: "agent", handoff: "pending" }]);
    expect(work.project("member", [first, second, second])).toEqual([
      { ...first, kind: "member", handoff: "unknown" },
      { ...second, kind: "member", handoff: "pending" },
    ]);
  });

  it("does not grant a clean handoff or create a seat from the absence of authorized work", () => {
    const work = seatHandoffs();
    expect(work.project("member", [])).toEqual([]);
    expect(work.project("agent", [{ id: "a", name: "A" }])[0].handoff).toBe("unknown");
  });
});

describe("execution ceilings", () => {
  const budget = { limitUnits: 500_000_000n, spentUnits: 320_000_000n, heldUnits: 80_000_000n };

  it("only projects current company grants and keeps local stops local", () => {
    const company = { scope: "company", scopeId: "org" } as const;
    const task = { scope: "task", scopeId: "root" } as const;
    const usage = { ...budget, version: 1, companyId: "org", receiptId: "private" };
    const rows = [
      { ...company, ...usage }, { ...task, ...usage, limitUnits: 0n },
      { ...task, ...usage, scope: "group" as const }, { ...task, ...usage, companyId: "other" },
    ];
    const view = visibleBudgets("org", [company, task], rows);
    expect(view.stopped).toBe(false);
    expect(view.budgets.map(row => [row.scope, row.level])).toEqual([["company", "warning"], ["task", "stopped"]]);
    expect(view.budgets[0]).not.toHaveProperty("receiptId");
    expect(visibleBudgets("org", [], rows)).toEqual({ budgets: [], stopped: true });
    expect(visibleBudgets("org", [company], [{ ...company, ...usage, limitUnits: 0n }]).stopped).toBe(true);
  });

  it("counts pending commitments at the 80% warning and 100% stop, including a zero limit", () => {
    expect(budgetLevel({ ...budget, heldUnits: budget.heldUnits - 1n })).toBe("normal");
    expect(budgetLevel(budget)).toBe("warning");
    expect(remainingUnits(budget)).toBe(100_000_000n);
    expect(budgetLevel({ ...budget, heldUnits: 179_999_999n })).toBe("warning");
    expect(budgetLevel({ ...budget, heldUnits: 180_000_000n })).toBe("stopped");
    expect(budgetLevel({ limitUnits: 0n, heldUnits: 0n, spentUnits: 0n })).toBe("stopped");
  });

  it("does not round a single unit across the warning boundary above MAX_SAFE_INTEGER", () => {
    const limitUnits = 9_223_372_036_854_775_805n;
    const spentUnits = limitUnits * 4n / 5n - 1n;
    const row = { limitUnits, spentUnits, heldUnits: 0n };
    expect(budgetLevel(row)).toBe("normal");
    expect(budgetLevel({ ...row, heldUnits: 1n })).toBe("warning");
    const projected = projectBudget({ ...row, scope: "company", scopeId: "company", version: 3 });
    expect(JSON.parse(JSON.stringify(projected))).toEqual({
      scope: "company", scopeId: "company", version: 3, limitUnits: "9223372036854775805",
      spentUnits: "7378697629483820643", heldUnits: "0", level: "normal",
    });
  });

  it("permits stopping new spend during a downgrade without forgiving existing holds", () => {
    expect(budgetChangeBlocked(budget, 501_000_000n, ["seats"])).toBe("seats");
    expect(budgetChangeBlocked(undefined, 1n, ["seats"])).toBe("seats");
    expect(budgetChangeBlocked(budget, 0n, ["subscription"])).toBe("subscription");
    expect(budgetChangeBlocked(budget, 0n, ["seats"])).toBeNull();
    const stopped = { ...budget, limitUnits: 0n };
    expect(remainingUnits(stopped)).toBe(0n);
    expect(budgetLevel(stopped)).toBe("stopped");
    expect(remainingUnits({ ...budget, heldUnits: 0n })).toBe(180_000_000n);
  });

  it("shares the root ceiling across siblings and deduplicates all three department dimensions", () => {
    const input = {
      companyId: "org", issueId: "first", rootId: "root", goalId: "goal", membershipId: "member", role: "operator",
      initiatorDepartmentId: "b", executorDepartmentId: "a", costDepartmentId: "b",
    };
    const scopes = executionBudgetScopes(input);
    expect(scopes.map(s => [s.scope, s.scopeId])).toEqual([
      ["company", "org"], ["department", "a"], ["department", "b"], ["goal", "goal"],
      ["group", "root"], ["member", "member"], ["role", "operator"], ["task", "first"],
    ]);
    const sibling = executionBudgetScopes({ ...input, issueId: "second" });
    expect(sibling.slice(0, -1)).toEqual(scopes.slice(0, -1));
    expect(sibling.at(-1)).toEqual({ scope: "task", scopeId: "second" });
    const root = executionBudgetScopes({ ...input, issueId: "root", executorDepartmentId: "b" });
    expect(root.filter(s => s.scope === "department")).toHaveLength(1);
    expect(root.filter(s => s.scopeId === "root").map(s => s.scope)).toEqual(["group", "task"]);
  });

  it("requires a definite positive capacity answer and preserves the stated reason", () => {
    expect(capacityBlockers("ok")).toEqual([]);
    for (const reason of ["subscription", "wallet", "budget", "risk"]) {
      expect(capacityBlockers(reason)).toEqual([reason]);
    }
    for (const value of ["", null, undefined, "unknown", true]) expect(capacityBlockers(value)).toEqual(["unknown"]);
  });
});
