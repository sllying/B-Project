import { and, desc, eq, inArray } from "drizzle-orm";
import {
  coordinationCards as cards, coordinationDeliveries as history, coordinationProposals as proposals,
} from "@paperclipai/db";
import {
  coordinationReviewAllowed, type CoordinationCommand, type CoordinationDecision, type CoordinationSpec,
} from "@paperclipai/shared";
import { conflict } from "../../errors.js";
import { assertVersion, invisible, type CommandResult, type CoordinationContext } from "./context.js";
import { assertCardAccess, byIssue, lockCard } from "./plan-access.js";
import {
  canSign, checkAcceptance, checkDelivery, checkInputVersions, checkSubmission, planDigest,
  sameGeneration, type PlanCard,
} from "./plan-rules.js";
import { quoteVersions } from "./private.js";
import { assertNoPendingConflict } from "./responsibility-read.js";

type DeliveryCommand = Extract<CoordinationCommand, { action: "submit" | "review" }>;

export async function checkInputs(ctx: CoordinationContext, issueId: string, spec: CoordinationSpec) {
  checkInputVersions(spec, await quoteVersions(ctx, issueId, spec.inputs.map((row) => row.lineId)));
}

// This also checks the actual executor after a handoff. Only a genuinely
// personal scope, signed by that same current owner, permits self-review.
async function assertReviewers(ctx: CoordinationContext, card: PlanCard) {
  const { spec, executorUserId } = card;
  if (executorUserId !== spec.reviewerUserId && spec.executorUserId !== spec.reviewerUserId) return;
  const reviewer = await ctx.memberFor(spec.reviewerUserId);
  if (executorUserId !== spec.executorUserId || !sameGeneration(card.generations, reviewer) ||
      !coordinationReviewAllowed(spec, reviewer.userId, null)) throw invisible();
  const [approval] = await ctx.tx.select({
    approverUserId: proposals.approverUserId, generations: proposals.generations, spec: proposals.spec,
  }).from(proposals).where(and(
    eq(proposals.companyId, ctx.companyId), eq(proposals.issueId, card.issueId),
    eq(proposals.status, "approved"), inArray(proposals.kind, ["create", "modify"]),
  )).orderBy(desc(proposals.expectedVersion)).limit(1);
  if (!approval || !canSign(reviewer, approval) || planDigest(approval.spec) !== planDigest(spec)) throw invisible();
}

// Approval consumes a human decision already present in the append-only
// history. It cannot supply a decision or substitute a native issue status.
export async function acceptedManifest(ctx: CoordinationContext, card: PlanCard) {
  checkAcceptance(card);
  await assertReviewers(ctx, card);
  const reviewer = await ctx.memberFor(card.spec.reviewerUserId);
  const executor = await ctx.memberFor(card.executorUserId);
  for (const member of [executor, reviewer]) {
    await ctx.issue(card.issueId, true, member);
    await assertCardAccess(ctx, card, member);
  }
  const [event] = await ctx.tx.select().from(history).where(and(
    eq(history.companyId, ctx.companyId), eq(history.issueId, card.issueId),
    eq(history.cardVersion, card.version), eq(history.actorUserId, reviewer.userId),
  ));
  if (!event || event.generations[reviewer.userId] !== reviewer.generation ||
      planDigest(event.decision) !== planDigest(card.decision) || planDigest(event.delivery) !== planDigest(card.delivery)) {
    throw conflict("交付与本人验收记录不一致，请重新核对");
  }
}

export async function recordDelivery(ctx: CoordinationContext, command: DeliveryCommand, replay?: CommandResult) {
  const issue = await ctx.issue(command.issueId, true);
  const card = await lockCard(ctx, issue.id);
  if (!card) throw invisible();
  await assertCardAccess(ctx, card, ctx.member);
  const review = command.action === "review";
  if ((review ? card.spec.reviewerUserId : card.executorUserId) !== ctx.userId) throw invisible();
  if (replay) {
    if (replay.targetId !== card.id) throw invisible();
    return replay;
  }
  assertVersion(card.version, command.expectedVersion);
  await assertNoPendingConflict(ctx, issue.id);
  if (!review || command.decision === "accept") {
    await assertReviewers(ctx, card);
    await checkInputs(ctx, issue.id, card.spec);
  }
  if (issue.status === "cancelled" || issue.checkoutRunId || issue.executionRunId || issue.claimTokenHash ||
      (issue.goalId && issue.goalId !== card.goalId)) {
    throw conflict("原工单已取消、目标变化或仍被签出，请先核对");
  }
  const now = await ctx.now();
  let decision: CoordinationDecision | null = null;
  let delivery = card.delivery;
  if (command.action === "submit") {
    if (card.status !== "active" || !card.claimedAt || card.wait || card.pausedFrom) {
      throw conflict("请先认领并处理等待或接管事项");
    }
    delivery = checkSubmission(card, command.delivery);
  } else {
    if (card.status !== "submitted" || !delivery) throw conflict("当前没有可验收的交付");
    if (command.decision === "accept") {
      checkDelivery(card.spec, delivery);
      const executor = await ctx.memberFor(card.executorUserId);
      await ctx.issue(issue.id, true, executor);
      await assertCardAccess(ctx, card, executor);
    }
    decision = {
      decision: command.decision, reviewerUserId: ctx.userId, reason: command.reason, decidedAt: now.toISOString(),
    };
  }
  const version = card.version + 1;
  const [changed] = await ctx.tx.update(cards).set({
    version, updatedAt: now, delivery, decision, firstDecision: card.firstDecision ?? decision, followUps: [],
    status: !decision ? "submitted" : decision.decision === "accept" ? "accepted" : "active",
    lastProgressAt: decision?.decision === "return" ? card.lastProgressAt : now,
  }).where(and(byIssue(ctx, issue.id), eq(cards.version, card.version))).returning({ id: cards.id });
  if (!changed) throw conflict("卡片已更新，请刷新");
  await ctx.tx.insert(history).values({
    companyId: ctx.companyId, issueId: issue.id, cardVersion: version, actorUserId: ctx.userId,
    generations: card.generations, delivery, decision, createdAt: now,
  });
  return { targetId: changed.id, version };
}
