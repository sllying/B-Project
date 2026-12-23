import type { ExecutionBlockReason, ExecutionBudget, ExecutionScope, ExecutionSubscription } from "@paperclipai/shared";

export type BudgetScope = { scope: ExecutionScope; scopeId: string };
type BudgetUsage = { limitUnits: bigint; spentUnits: bigint; heldUnits: bigint };
type Term = {
  enabled: boolean; validFrom: Date; expiresAt: Date;
  memberLimit: number; agentLimit: number;
};
type Seats = { memberCount: number; agentCount: number };

// Both grants must refer to the current membership, including after a
// departure and rejoin under the very same account and company.
export function currentAttribution(
  live: string | undefined, approved: string | null, mapped: string | null,
): boolean {
  return Boolean(live && live === approved && live === mapped);
}

export function entitlementStatus(term: Term, now: Date): ExecutionSubscription["status"] {
  if (term.validFrom > now) return "scheduled";
  if (term.expiresAt <= now) return "expired";
  if (!term.enabled || !(term.validFrom <= now && now < term.expiresAt)) return "suspended";
  return "active";
}

// Exactly at the cap is valid for incumbents. Admission of another person
// or resident Agent is serialized on the native tables by the seat guard.
export function entitlementBlockers(subscription: (Term & Seats) | null, now: Date): ExecutionBlockReason[] {
  if (!subscription || entitlementStatus(subscription, now) !== "active") return ["subscription"];
  if (subscription.memberCount > subscription.memberLimit || subscription.agentCount > subscription.agentLimit) {
    return ["seats"];
  }
  return [];
}

export function remainingUnits(row: BudgetUsage) {
  const available = row.limitUnits - row.spentUnits - row.heldUnits;
  return available > 0n ? available : 0n;
}

export function budgetLevel(row: BudgetUsage): ExecutionBudget["level"] {
  const committed = row.spentUnits + row.heldUnits;
  if (committed >= row.limitUnits) return "stopped";
  return committed * 5n >= row.limitUnits * 4n ? "warning" : "normal";
}

export function projectBudget(row: BudgetUsage & BudgetScope & { version: number }): ExecutionBudget {
  return {
    scope: row.scope, scopeId: row.scopeId, version: row.version, level: budgetLevel(row),
    limitUnits: row.limitUnits.toString(), heldUnits: row.heldUnits.toString(), spentUnits: row.spentUnits.toString(),
  };
}

export function visibleBudgets(
  companyId: string, options: readonly BudgetScope[],
  rows: readonly (BudgetUsage & BudgetScope & { companyId: string; version: number })[],
) {
  const allowed = new Set(options.map(item => `${item.scope}/${item.scopeId}`));
  const budgets = rows.filter(row => row.companyId === companyId && allowed.has(`${row.scope}/${row.scopeId}`))
    .map(projectBudget);
  // A local stop on one task must not be reported as a company-wide stop.
  const company = budgets.find(row => row.scope === "company" && row.scopeId === companyId);
  return { budgets, stopped: !company || company.level === "stopped" };
}

export function budgetChangeBlocked(
  current: BudgetUsage | undefined, limit: bigint, blockers: readonly ExecutionBlockReason[],
) {
  if (blockers.includes("subscription")) return "subscription";
  // Owners can cut even below prior commitments (including an immediate
  // stop at zero). Existing holds finish against the original allocation.
  if (blockers.includes("seats") && limit > (current?.limitUnits ?? 0n)) return "seats";
  return null;
}

type Attribution = {
  companyId: string;
  membershipId: string;
  role: string;
  issueId: string;
  rootId: string;
  goalId: string;
  initiatorDepartmentId: string;
  executorDepartmentId: string;
  costDepartmentId: string;
};

// Scope IDs are native UUIDs or ASCII membership roles. Keep all three
// department references on the effect, even when they share one budget.
export function executionBudgetScopes(input: Attribution): BudgetScope[] {
  const departments = new Set([input.initiatorDepartmentId, input.executorDepartmentId, input.costDepartmentId]);
  return [
    { scope: "company", scopeId: input.companyId },
    ...[...departments].sort().map((scopeId) => ({ scope: "department" as const, scopeId })),
    { scope: "goal", scopeId: input.goalId },
    { scope: "group", scopeId: input.rootId },
    { scope: "member", scopeId: input.membershipId },
    { scope: "role", scopeId: input.role },
    { scope: "task", scopeId: input.issueId },
  ];
}

export function capacityBlockers(result: unknown): ExecutionBlockReason[] {
  switch (result) {
    case "ok": return [];
    case "subscription":
    case "wallet":
    case "risk":
    case "budget": return [result];
    default: return ["unknown"];
  }
}
