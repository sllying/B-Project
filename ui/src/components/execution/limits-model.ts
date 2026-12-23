import {
  EXECUTION_UNITS_PER_POINT,
  executionUnitsSchema,
  type ExecutionBoard,
  type ExecutionBudget,
  type ExecutionCommand,
  type ExecutionScope,
} from "@paperclipai/shared";

export const scopeNames: Record<ExecutionScope, string> = {
  company: "企业",
  department: "部门",
  role: "角色",
  member: "成员",
  goal: "目标",
  group: "任务组",
  task: "任务",
};

export function activeSubscription(board: ExecutionBoard, now: number) {
  const sub = board.subscription;
  const snapshot = Date.parse(board.asOf);
  return sub?.status === "active" && !board.blockers.includes("subscription")
    && Date.parse(sub.validFrom) <= snapshot && snapshot < Date.parse(sub.expiresAt)
    && Date.parse(sub.validFrom) <= now && now < Date.parse(sub.expiresAt);
}

export function canReadLimits(board: ExecutionBoard, now: number) {
  const snapshot = Date.parse(board.asOf);
  return board.canManage && Number.isFinite(now) && Number.isFinite(snapshot)
    && (board.accessExpiresAt === null || Math.max(now, snapshot) < Date.parse(board.accessExpiresAt));
}

export function canSetBudget(board: ExecutionBoard, now: number) {
  return canReadLimits(board, now) && activeSubscription(board, now);
}

export function overSeats({ subscription, blockers }: ExecutionBoard) {
  return blockers.includes("seats") || (!!subscription && (
    subscription.memberCount > subscription.memberLimit || subscription.agentCount > subscription.agentLimit
  ));
}

export type Seat = ExecutionBoard["seatOptions"][number];

export function seatLists(options: Seat[]) {
  const groups = { member: new Map<string, Seat>(), agent: new Map<string, Seat>() };
  for (const seat of options) {
    const group = groups[seat.kind];
    if (group.get(seat.id)?.handoff !== "pending") group.set(seat.id, seat);
  }
  return { member: [...groups.member.values()], agent: [...groups.agent.values()] };
}

export function budgetContext(board: ExecutionBoard) {
  return JSON.stringify([board.companyId, board.userId, board.viewerRevision, board.subscription?.version]);
}

export interface BudgetRow {
  context: string;
  key: string;
  scope: ExecutionScope;
  scopeId: string;
  label: string;
  selectable: boolean;
  budget?: ExecutionBudget;
}

// A root task may also identify a group. Keep those budgets independent.
function rowKey({ scope, scopeId }: Pick<ExecutionBudget, "scope" | "scopeId">) {
  return JSON.stringify([scope, scopeId]);
}

export function indexBudgets(board: ExecutionBoard) {
  const rows = new Map<string, BudgetRow>();
  if (!board.canManage) return rows;
  const context = budgetContext(board);
  for (const budget of board.budgets) {
    const key = rowKey(budget);
    const { scope, scopeId } = budget;
    rows.set(key, { context, key, scope, scopeId, label: scopeId, budget, selectable: false });
  }
  for (const option of board.budgetOptions) {
    const key = rowKey(option);
    rows.set(key, { context, key, ...option, budget: rows.get(key)?.budget, selectable: true });
  }
  return rows;
}

export function filterBudgets(rows: Iterable<BudgetRow>, scope: string, search: string) {
  const query = search.trim().toLowerCase();
  const groups: Record<ExecutionBudget["level"] | "unset", BudgetRow[]> = {
    stopped: [], warning: [], normal: [], unset: [],
  };
  for (const row of rows) {
    if (scope && row.scope !== scope) continue;
    if (query && !row.label.toLowerCase().includes(query) && !row.scopeId.toLowerCase().includes(query)) continue;
    groups[row.budget?.level ?? "unset"].push(row);
  }
  return [...groups.stopped, ...groups.warning, ...groups.normal, ...groups.unset];
}

const decimals = EXECUTION_UNITS_PER_POINT.toString().length - 1;

export function pointInput(units: string) {
  const digits = units.padStart(decimals + 1, "0");
  const fraction = digits.slice(-decimals).replace(/0+$/, "");
  return digits.slice(0, -decimals) + (fraction ? "." + fraction : "");
}

export function parseLimit(input: string): string | null {
  const value = input.trim();
  if (!/^\d{1,13}(?:\.\d{1,6})?$/.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  const units = BigInt(whole) * EXECUTION_UNITS_PER_POINT + BigInt(fraction.padEnd(decimals, "0"));
  const parsed = executionUnitsSchema.safeParse(units.toString());
  return parsed.success ? parsed.data : null;
}

export function budgetUse(limitUnits: string, budget: ExecutionBudget) {
  const limit = BigInt(limitUnits);
  const used = BigInt(budget.spentUnits) + BigInt(budget.heldUnits);
  const remaining = limit > used ? limit - used : 0n;
  const percent = limit > used ? used * 100n / limit : 100n;
  return {
    used: used.toString(),
    remaining: remaining.toString(),
    excess: used > limit ? (used - limit).toString() : "0",
    percent: percent.toString(),
    level: used >= limit ? "stopped" : percent >= 80n ? "warning" : "normal",
  } as const;
}

export function budgetChanged(base: BudgetRow, current: BudgetRow) {
  return base.context !== current.context || base.key !== current.key || base.label !== current.label
    || base.budget?.version !== current.budget?.version
    || base.budget?.limitUnits !== current.budget?.limitUnits
    || base.budget?.heldUnits !== current.budget?.heldUnits
    || base.budget?.spentUnits !== current.budget?.spentUnits;
}

export function limitError(row: BudgetRow, limit: string | null, reduceOnly: boolean) {
  if (limit === null) return "invalid";
  if (reduceOnly && BigInt(limit) > BigInt(row.budget?.limitUnits ?? "0")) return "seats";
  return null;
}

// Resolve the target again at submission. Never rebase a stale draft implicitly.
export function budgetCommand(
  board: ExecutionBoard, base: BudgetRow, input: string, now: number,
): Extract<ExecutionCommand, { action: "setBudget" }> | null {
  if (!canSetBudget(board, now)) return null;
  const current = indexBudgets(board).get(base.key);
  const limitUnits = parseLimit(input);
  if (!current?.selectable || budgetChanged(base, current) || limitUnits === null
    || limitUnits === current.budget?.limitUnits || limitError(current, limitUnits, overSeats(board))) return null;
  return {
    action: "setBudget", scope: current.scope, scopeId: current.scopeId,
    expectedVersion: current.budget?.version ?? 0, limitUnits,
  };
}
