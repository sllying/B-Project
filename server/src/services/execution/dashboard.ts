import type { ExecutionBoard, ExecutionBlockReason } from "@paperclipai/shared";
import type { ProjectionContext } from "../coordination/access.js";
import { readExecutionLimits } from "./budget.js";
import { executionEnabled } from "./decision.js";
import { readExecutionWallet } from "./wallet.js";

// The limits service checks each scoped budget against live object grants.
// A company directory, subscription, ledger and batch balances are owner-only.
// No board query joins private effects, prompts, or upstream cost events.
export async function dashboard(ctx: ProjectionContext): Promise<ExecutionBoard> {
  const { companyId, userId, viewerRevision } = ctx;
  const canManage = ctx.role === "owner";
  const limits = await readExecutionLimits(ctx);
  const finance = canManage ? await readExecutionWallet(ctx.tx, companyId, userId) : null;
  const blockers = new Set<ExecutionBlockReason>(limits.blockers);
  if (!executionEnabled()) blockers.add("disabled");
  for (const reason of finance?.blockers ?? []) blockers.add(reason);
  return {
    companyId, userId, viewerRevision, accessExpiresAt: ctx.accessExpiresAt,
    canManage, blockers: [...blockers],
    asOf: finance?.asOf ?? (await ctx.now()).toISOString(),
    wallet: finance?.wallet ?? null,
    ledger: finance?.ledger ?? [],
    ledgerTruncated: finance?.ledgerTruncated ?? false,
    subscription: canManage ? limits.subscription : null,
    budgets: canManage ? limits.budgets : [],
    budgetOptions: canManage ? limits.budgetOptions : [],
    seatOptions: canManage ? limits.seatOptions : [],
    members: canManage ? limits.members : [],
  };
}
