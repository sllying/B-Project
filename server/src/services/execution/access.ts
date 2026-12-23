import { coordinationCards } from "@paperclipai/db";
import type { ExecutionAction } from "@paperclipai/shared";
import { checkIssue } from "../quote-access.js";
import { invisible, type CoordinationContext } from "../coordination/context.js";
import { assertCardAccess, byIssue, lockCard } from "../coordination/plan-access.js";
import { sameGeneration, type PlanCard } from "../coordination/plan-rules.js";

type CardAction = Exclude<ExecutionAction, "setBudget">;

// Narrow an existing P2 grant. A participant in the audience, a former
// executor and a card manager have no implicit access to a paid suggestion.
function executionRoles(
  ctx: Pick<CoordinationContext, "member">,
  card: Pick<PlanCard, "executorUserId" | "generations" | "spec">,
  action?: CardAction,
) {
  const { member } = ctx;
  const enrolled = sameGeneration(card.generations, member);
  const isExecutor = enrolled && member.userId === card.executorUserId;
  const isReviewer = enrolled && member.userId === card.spec.reviewerUserId;
  const isOwner = member.role === "owner";
  if (member.role === "viewer" || !(isExecutor || isReviewer || isOwner)) throw invisible();
  if ((action === "authorize" || action === "execute") && !isExecutor) throw invisible();
  if (action === "approve" && !isOwner) throw invisible();
  return { isExecutor, isReviewer, isOwner };
}

// Only enacted plans reach coordination.cards (guard_card / check_approval).
// The same Issue lock protects P1 grants and serializes P2 card changes.
// Do not use the management fallback, even when resolving an old receipt.
export async function executionAccess(
  ctx: CoordinationContext, issueId: string, write: boolean, action?: CardAction,
) {
  const issue = await ctx.issue(issueId, write);
  if (!write) await checkIssue(ctx.tx, issue, ctx.member, true);
  const card = write ? await lockCard(ctx, issue.id) :
    (await ctx.tx.select().from(coordinationCards).where(byIssue(ctx, issue.id)).for("share"))[0];
  if (!card) throw invisible();
  await assertCardAccess(ctx, card, ctx.member);
  return { issue, card, ...executionRoles(ctx, card, action) };
}
