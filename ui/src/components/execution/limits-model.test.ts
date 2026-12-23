import { describe, expect, it } from "vitest";
import { executionBoardSchema, executionCommandSchema, type ExecutionBoard, type ExecutionBudget } from "@paperclipai/shared";
import {
  budgetChanged, budgetCommand, budgetUse, canReadLimits, canSetBudget, filterBudgets, indexBudgets,
  overSeats, parseLimit, pointInput, seatLists, type Seat,
} from "./limits-model";

const now = Date.parse("2026-01-01T00:00:00Z");
const instant = (ms: number) => new Date(ms).toISOString();
const scope = { scope: "task", scopeId: crypto.randomUUID() } as const;
const budget: ExecutionBudget = {
  ...scope, version: 3, limitUnits: "10", heldUnits: "3", spentUnits: "5", level: "warning",
};
const subscription = {
  status: "active", plan: "test", version: 2, validFrom: instant(now), expiresAt: instant(now + 1000),
  memberCount: 1, memberLimit: 1, agentCount: 0, agentLimit: 0,
} as const;

function board(changes: Partial<ExecutionBoard> = {}): ExecutionBoard {
  return executionBoardSchema.parse({
    companyId: crypto.randomUUID(), userId: crypto.randomUUID(), viewerRevision: "a".repeat(64), accessExpiresAt: null,
    canManage: true, blockers: ["disabled"], asOf: instant(now), ledgerTruncated: false, members: [], ledger: [], seatOptions: [],
    budgetOptions: [{ ...scope, label: "task" }], budgets: [budget], subscription, wallet: null, ...changes,
  });
}

function first(view: ExecutionBoard) {
  return [...indexBudgets(view).values()][0];
}

describe("execution point limits", () => {
  it("round trips six places and the exact PG bigint boundary without floating point", () => {
    for (const units of ["0", "1", "1000", "1000000", "1000001", "9007199254740993", "9223372036854775807"]) {
      expect(parseLimit(pointInput(units))).toBe(units);
    }
    expect(parseLimit(" 0001.50 ")).toBe("1500000");
    expect(parseLimit("9223372036854.775807")).toBe("9223372036854775807");
    for (const invalid of ["", " ", "-1", "0.", "1e2", "+2", "1,000", "0.0000001", "9223372036854.775808"]) {
      expect(parseLimit(invalid)).toBeNull();
    }
  });

  it("includes holds once, warns at 80%, and never rounds a live budget to stopped", () => {
    expect(budgetUse("11", budget)).toMatchObject({ remaining: "3", level: "normal" });
    expect(budgetUse("10", budget)).toMatchObject({ remaining: "2", level: "warning", percent: "80" });
    expect(budgetUse("8", budget)).toMatchObject({ remaining: "0", level: "stopped", excess: "0" });
    expect(budgetUse("7", budget)).toMatchObject({ remaining: "0", excess: "1", level: "stopped" });
    expect(budgetUse("0", { ...budget, spentUnits: "0", heldUnits: "0" })).toMatchObject({ remaining: "0", level: "stopped" });
    expect(budgetUse("9223372036854775807", { ...budget, spentUnits: "9223372036854775803" }))
      .toMatchObject({ remaining: "1", level: "warning", percent: "99" });
  });

  it("uses only projected targets and versions, including a root task with its own group cap", () => {
    const view = board({ budgetOptions: [
      { ...scope, label: "task" }, { scope: "group", scopeId: scope.scopeId, label: "group" },
    ] });
    const [task, group] = [...indexBudgets(view).values()];
    expect(budgetCommand(view, task, "0.000007", now)?.limitUnits).toBe("7");
    expect(budgetCommand(view, task, "0", now)?.limitUnits).toBe("0");
    expect(budgetCommand(view, task, "0.000010", now)).toBeNull();
    expect(budgetCommand(view, task, "0.000008", now))
      .toEqual({ action: "setBudget", ...scope, expectedVersion: 3, limitUnits: "8" });
    expect(executionCommandSchema.parse(budgetCommand(view, group, "0", now)))
      .toEqual({ action: "setBudget", scope: "group", scopeId: scope.scopeId, expectedVersion: 0, limitUnits: "0" });
    expect(budgetCommand({ ...view, budgetOptions: [] }, task, "1", now)).toBeNull();
  });

  it("requires a fresh decision after concurrent edits or reservations, including first creation", () => {
    const view = board();
    const base = first(view);
    for (const change of [{ version: 4 }, { heldUnits: "4" }, { spentUnits: "4" }]) {
      const updated = { ...view, budgets: [{ ...budget, ...change }] };
      expect(budgetChanged(base, first(updated))).toBe(true);
      expect(budgetCommand(updated, base, "1", now)).toBeNull();
      expect(budgetCommand(updated, first(updated), "1", now)?.expectedVersion).toBe(updated.budgets[0].version);
    }
    expect(budgetCommand(view, first({ ...view, budgets: [] }), "1", now)).toBeNull();
  });

  it("refuses stale ownership, session scope, term, and visibility", () => {
    const view = board();
    const row = first(view);
    const changed: Partial<ExecutionBoard>[] = [
      { canManage: false }, { companyId: crypto.randomUUID() }, { userId: crypto.randomUUID() },
      { viewerRevision: "b".repeat(64) }, { accessExpiresAt: instant(now) }, { subscription: null },
      { subscription: { ...subscription, version: 3 } }, { subscription: { ...subscription, status: "suspended" } },
      { subscription: { ...subscription, status: "scheduled" } }, { subscription: { ...subscription, status: "expired" } },
      { asOf: instant(now - 1) }, { blockers: ["subscription"] },
    ];
    for (const change of changed) expect(budgetCommand({ ...view, ...change }, row, "1", now)).toBeNull();
    expect(indexBudgets({ ...view, canManage: false }).size).toBe(0);
    expect(canSetBudget(view, now - 1)).toBe(false);
    expect(canSetBudget(view, now + 1000)).toBe(false);
    expect(canSetBudget(view, now)).toBe(true);
  });

  it("hides limits and blocks writes when either clock reaches access expiry", () => {
    const view = board({ accessExpiresAt: instant(now + 1) });
    const expired = { ...view, asOf: instant(now + 1) };
    expect(canReadLimits(view, now)).toBe(true);
    expect(canReadLimits(view, now + 1)).toBe(false);
    expect(canReadLimits(expired, now)).toBe(false);
    expect(canSetBudget(view, now)).toBe(true);
    expect(canSetBudget(expired, now)).toBe(false);
    expect(budgetCommand(expired, first(view), "1", now)).toBeNull();
  });

  it("rejects invalid access times and still allows authorized reads without a subscription", () => {
    const view = board({ subscription: null });
    expect(canReadLimits(view, now)).toBe(true);
    expect(canReadLimits({ ...view, canManage: false }, now)).toBe(false);
    expect(canReadLimits({ ...view, asOf: "invalid" }, now)).toBe(false);
    expect(canReadLimits({ ...view, accessExpiresAt: "" }, now)).toBe(false);
    expect(canReadLimits(view, Number.NaN)).toBe(false);
    expect(canSetBudget(view, now)).toBe(false);
  });

  it("distinguishes full seats from excess and only permits reductions during excess", () => {
    const view = board();
    expect(overSeats(view)).toBe(false);
    expect(budgetCommand(view, first(view), "1", now)).not.toBeNull();
    for (const excess of [{ agentCount: 1 }, { memberCount: 2 }]) {
      const over = { ...view, subscription: { ...subscription, ...excess } };
      expect(overSeats(over)).toBe(true);
      expect(budgetCommand(over, first(over), "1", now)).toBeNull();
      expect(budgetCommand(over, first(over), "0.000009", now)?.limitUnits).toBe("9");
      expect(budgetCommand(over, first(over), "0", now)?.limitUnits).toBe("0");
      const unset = { ...over, budgets: [] };
      expect(budgetCommand(unset, first(unset), "0", now)?.limitUnits).toBe("0");
      expect(budgetCommand(unset, first(unset), "0.000001", now)).toBeNull();
    }
    expect(budgetCommand({ ...view, blockers: ["seats"] }, first(view), "1", now)).toBeNull();
  });

  it("deduplicates seat details by kind and ID, preserving positive handoff evidence", () => {
    let reads = 0;
    const seats: Seat[] = [];
    for (let i = 0; i < 500; ++i) {
      for (const kind of ["agent", "member"] as const) {
        const id = String(i);
        const seat: Seat = {
          kind, name: "shared", handoff: "unknown",
          get id() {
            if (++reads > 8000) throw new Error("Repeated scan of the seat list");
            return id;
          },
        };
        seats.push(seat, { ...seat, handoff: "pending" }, seat);
      }
    }
    const lists = seatLists(seats);
    expect(lists.agent).toHaveLength(500);
    expect(lists.member).toHaveLength(500);
    expect(lists.member.every(seat => seat.handoff === "pending")).toBe(true);
    expect(seatLists([{ id: "1", kind: "member", name: "", handoff: "unknown" }]).member[0].handoff)
      .toBe("unknown");
  });

  it("prioritizes stops and warnings while keeping unconfigured targets searchable", () => {
    const entries = indexBudgets(board({
      budgets: [budget, { ...budget, scope: "company", scopeId: "company", level: "stopped" }],
      budgetOptions: [{ ...scope, label: "Task" }, { ...scope, scope: "group", label: "Root" }],
    }));
    expect(filterBudgets(entries.values(), "", "").map(row => row.scope)).toEqual(["company", "task", "group"]);
    expect(filterBudgets(entries.values(), "group", " root ")).toMatchObject([{ label: "Root" }]);
    expect(filterBudgets(entries.values(), "task", "ROOT")).toEqual([]);
    expect(filterBudgets(entries.values(), "", scope.scopeId)).toHaveLength(2);
  });

  it("indexes a large authorized list with bounded reads per target", () => {
    const size = 1000;
    let reads = 0;
    const budgets = Array.from({ length: size }, (_, i) => ({
      ...budget, get scopeId() {
        if (++reads > size * 4) throw new Error("Repeated scan of the budget list");
        return String(i);
      },
    }));
    const budgetOptions = Array.from({ length: size }, (_, i) => ({ ...scope, scopeId: String(i), label: String(i) }));
    const entries = indexBudgets({ ...board(), budgets, budgetOptions });
    expect(entries.size).toBe(size);
    const matches = filterBudgets(entries.values(), "task", "9");
    expect(matches.length).toBe(271);
    expect(matches.every(row => row.selectable && row.budget)).toBe(true);
  });
});
