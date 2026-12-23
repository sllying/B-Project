import { and, asc, eq, sql } from "drizzle-orm";
import { budgetPolicies, executionBudgets as budgets } from "@paperclipai/db";
import type { ExecutionBoard, ExecutionCommand } from "@paperclipai/shared";
import { conflict } from "../../errors.js";
import type { ProjectionContext } from "../coordination/access.js";
import { assertVersion, invisible, type CommandResult, type CoordinationContext } from "../coordination/context.js";
import { visible } from "../coordination/plan-access.js";
import { executionAccess } from "./access.js";
import { budgetDirectory } from "./budget-options.js";
import { budgetChangeBlocked, remainingUnits, visibleBudgets, type BudgetScope } from "./budget-policy.js";
import { readEntitlement } from "./entitlement.js";
import { readSeatOptions } from "./seats.js";

export { resolveExecutionBudgetScopes } from "./budget-scopes.js";

type Limits = Pick<ExecutionBoard, "subscription" | "members" | "seatOptions" | "budgetOptions" | "budgets" | "blockers">;
type SetBudget = Extract<ExecutionCommand, { action: "setBudget" }>;

function byScope(companyId: string, target: BudgetScope) {
  return and(eq(budgets.companyId, companyId), eq(budgets.scope, target.scope), eq(budgets.scopeId, target.scopeId));
}

export async function readExecutionLimits(ctx: ProjectionContext): Promise<Limits> {
  const { tx, companyId } = ctx;
  const { subscription, blockers } = await readEntitlement(tx, companyId);
  const empty = { members: [], seatOptions: [], budgetOptions: [], budgets: [] };
  if (ctx.role !== "owner") {
    return { ...empty, subscription: null, blockers: blockers.filter(reason => reason === "subscription") };
  }

  const rows = await tx.select().from(budgets).where(eq(budgets.companyId, companyId))
    .orderBy(asc(budgets.scope), asc(budgets.scopeId));
  if (!subscription && !rows.length) return { ...empty, subscription, blockers };

  const { budgetOptions, members, work } = await budgetDirectory(ctx);
  const cards = budgetOptions.filter(item => item.scope === "task").map(item => item.scopeId);
  const seatOptions = await readSeatOptions(ctx, members, cards, work);
  const projected = visibleBudgets(companyId, budgetOptions, rows);
  if (projected.stopped) blockers.push("budget");
  return { members, budgetOptions, seatOptions, subscription, budgets: projected.budgets, blockers };
}

export async function readExecutionTaskRemaining(ctx: CoordinationContext, issueId: string): Promise<string | null> {
  if (ctx.role !== "owner") return null;
  const probe = ctx.fork();
  if (!await visible(() => executionAccess(probe, issueId, false))) return null;
  const [row] = await ctx.tx.select({
    limitUnits: budgets.limitUnits, heldUnits: budgets.heldUnits, spentUnits: budgets.spentUnits,
  }).from(budgets).where(byScope(ctx.companyId, { scope: "task", scopeId: issueId }));
  if (!row) return null;
  probe.accept();
  return remainingUnits(row).toString();
}

// Replays can only acknowledge a receipt. Do not require an active plan or
// the old budget version, but recheck the object and current owner grant.
export async function assertExecutionBudgetReplay(ctx: CoordinationContext, targetId: string) {
  if (ctx.role !== "owner") throw invisible();
  const [target] = await ctx.tx.select({ scope: budgets.scope, scopeId: budgets.scopeId })
    .from(budgets).where(and(eq(budgets.companyId, ctx.companyId), eq(budgets.id, targetId)));
  if (!target) throw invisible();
  await budgetDirectory(ctx, target);
}

// withExecutionCommand already holds the native company accounting lock.
// Only the ceiling and its receipt are owner-writable. The database derives
// any prior usage at creation and owns all subsequent ledger transitions.
export async function setExecutionBudget(
  ctx: CoordinationContext, command: SetBudget, receiptId: string,
): Promise<CommandResult> {
  const { tx, companyId } = ctx;
  if (ctx.role !== "owner") throw invisible();
  await tx.select({ id: budgetPolicies.id }).from(budgetPolicies)
    .where(eq(budgetPolicies.companyId, companyId)).orderBy(asc(budgetPolicies.id)).for("update");
  await budgetDirectory(ctx, command);
  await tx.execute(sql`select metering.lock_wallet(${companyId}::uuid)`);
  const [current] = await tx.select().from(budgets).where(byScope(companyId, command)).for("update");
  assertVersion(current?.version ?? 0, command.expectedVersion);
  // Check after any lock wait, and carry the deadline to the P2 commit guard.
  const term = await readEntitlement(tx, companyId);
  if (!term.id || !term.until) throw conflict("需要有效订阅才能设置预算");
  ctx.validUntil(term.until);
  const limitUnits = BigInt(command.limitUnits);
  if (budgetChangeBlocked(current, limitUnits, term.blockers)) throw conflict("名额已超限，暂不能提高预算");

  const change = {
    version: command.expectedVersion + 1, limitUnits, receiptId, updatedAt: sql`clock_timestamp()`,
  };
  const returning = { targetId: budgets.id, version: budgets.version };
  const [saved] = current
    ? await tx.update(budgets).set(change).where(and(
        byScope(companyId, command), eq(budgets.id, current.id), eq(budgets.version, command.expectedVersion),
      )).returning(returning)
    : await tx.insert(budgets).values({
        ...change, companyId, scope: command.scope, scopeId: command.scopeId,
      }).onConflictDoNothing().returning(returning);
  if (!saved) throw conflict("预算已更新，请刷新核对");
  return saved;
}
