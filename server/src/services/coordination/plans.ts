import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { coordinationCards as cards, coordinationProposals as proposals } from "@paperclipai/db";
import type { CoordinationCommand } from "@paperclipai/shared";
import { conflict, HttpError } from "../../errors.js";
import { checkIssue } from "../quote-access.js";
import {
  invisible, type BoardIssue, type CommandResult, type CoordinationContext,
} from "./context.js";
import {
  assertCardAccess, assertManagement, assertUnbound, byIssue, lockCard, proposalBlocks, scopeGenerations,
} from "./plan-access.js";
import { acceptedManifest, checkInputs, recordDelivery } from "./plan-delivery.js";
import { inspectImpact, lockPlanIssue } from "./plan-impact.js";
import { plansBoard as board, plansDetail as detail } from "./plan-read.js";
import {
  canPropose, canSign, checkChange, checkCompletion, checkPlanConflict, checkProposalWindow, checkScope,
  checkSignature, cumulativeSpend, planDigest, sameGeneration, type PlanCard, type Proposal,
} from "./plan-rules.js";
import { hasPendingConflict } from "./responsibility-read.js";
import { checkOpenIssue, requireSubstance } from "./responsibility-rules.js";

export type { PlanCard } from "./plan-rules.js";
export { canReadCard, loadCard, lockCard } from "./plan-access.js";
export const plansBoard = (ctx: CoordinationContext) => board(ctx, isCurrent);
export const plansDetail = (ctx: CoordinationContext, issueId: string) => detail(ctx, issueId, isCurrent);

type Propose = Extract<CoordinationCommand, { action: "propose" }>;
type Decide = Extract<CoordinationCommand, { action: "decideProposal" }>;
type Subject = Pick<Proposal, "id" | "goalId" | "kind" | "expectedVersion" | "spec" | "reason" |
  "createdAt" | "expiresAt" | "proposerUserId" | "approverUserId">;

function byId(ctx: CoordinationContext, id: string) {
  return and(eq(proposals.companyId, ctx.companyId), eq(proposals.id, id));
}

// Both request and approval take the leaf Issue lock before the card. Only the
// approved path can activate a scope. No generic approval or issue is mutated.
async function freeze(
  ctx: CoordinationContext, issue: BoardIssue, card: PlanCard | undefined, subject: Subject,
  acknowledgedConflict: boolean,
) {
  const { kind, spec, goalId, expiresAt } = subject;
  const proposer = await ctx.memberFor(subject.proposerUserId);
  const approver = await ctx.memberFor(subject.approverUserId);
  if (approver.role !== "owner" || !canPropose(proposer, issue, card)) throw invisible();
  await ctx.issue(issue.id, true, proposer);
  await ctx.issue(issue.id, true, approver);
  if (card) {
    assertManagement(ctx, card, proposer);
    assertManagement(ctx, card, approver);
  } else await assertUnbound(ctx, issue.id);
  checkChange(subject, card);
  const pendingConflict = card ? await hasPendingConflict(ctx, issue.id) : false;
  checkPlanConflict(subject, proposer, pendingConflict, acknowledgedConflict);
  const now = await ctx.now();
  checkProposalWindow(subject.createdAt, expiresAt, now);
  ctx.validUntil(expiresAt);
  const spent = card ? cumulativeSpend(card) : 0;
  if (spec) {
    checkOpenIssue(issue, "propose");
    checkScope(spec, now, card);
    await checkInputs(ctx, issue.id, spec);
    ctx.validUntil(new Date(spec.nextCheckinAt));
  }
  const scope = spec ? await scopeGenerations(ctx, issue.id, spec, approver) : card!.generations;
  const { impact, blocked, dependencyVersion } = await inspectImpact(ctx, issue, goalId, kind, spent, pendingConflict);
  if (kind === "complete" && card) {
    await assertCardAccess(ctx, card, proposer);
    await assertCardAccess(ctx, card, approver);
    await acceptedManifest(ctx, card);
    checkCompletion(issue.status, impact, blocked);
    await checkInputs(ctx, issue.id, card.spec);
  }
  const frozen = {
    ...subject, companyId: ctx.companyId, issueId: issue.id, issueVersion: issue.statusVersion,
    beforeSpec: card?.spec ?? null, impact,
    generations: { ...scope, [proposer.userId]: proposer.generation, [approver.userId]: approver.generation },
  };
  const digest = planDigest({
    frozen, scope, dependencyVersion, status: issue.status, claimEpoch: issue.claimEpoch, nativeGoalId: issue.goalId,
    assignee: [issue.assigneeAgentId, issue.assigneeUserId, issue.responsibleUserId],
    execution: [issue.checkoutRunId, issue.executionRunId],
    card: card && [card.id, card.status, card.executorUserId, card.generations, card.delivery, card.decision],
  });
  return { frozen, digest, scope };
}

async function revalidate(ctx: CoordinationContext, issue: BoardIssue, card: PlanCard | undefined, row: Proposal) {
  const current = await freeze(ctx, issue, card, {
    id: row.id, kind: row.kind, goalId: row.goalId, expectedVersion: row.expectedVersion, reason: row.reason,
    createdAt: row.createdAt, expiresAt: row.expiresAt, spec: row.spec,
    proposerUserId: row.proposerUserId, approverUserId: row.approverUserId,
  }, row.impact.hasPendingConflict);
  if (current.digest !== row.digest || current.frozen.issueVersion !== row.issueVersion ||
      planDigest(current.frozen.impact) !== planDigest(row.impact) ||
      planDigest(current.frozen.beforeSpec) !== planDigest(row.beforeSpec) ||
      planDigest(current.frozen.generations) !== planDigest(row.generations)) {
    throw conflict("提议范围、人员或依赖已更新，请退回后重新申请");
  }
  return current.scope;
}

// Preview uses the same approval rules without upgrading native read locks.
// An invalid participant or an elapsed binding must not invalidate the entire
// dashboard, or prevent the designated owner from returning the proposal.
async function isCurrent(ctx: CoordinationContext, issue: BoardIssue, card: PlanCard | undefined, row: Proposal) {
  if (row.expectedVersion !== (card?.version ?? 0) || row.issueVersion !== issue.statusVersion ||
      row.impact.issueUpdatedAt !== issue.updatedAt.toISOString()) return false;
  const probe = ctx.fork();
  const preview: CoordinationContext = {
    ...probe,
    async issue(id, mutate, member = probe.member) {
      const current = await probe.issue(id, false, member);
      if (mutate) {
        if (member.role === "viewer") throw invisible();
        await checkIssue(probe.tx, current, member, true);
      }
      return current;
    },
  };
  try {
    await revalidate(preview, issue, card, row);
    // This is an action hint only. The reader's own access was already
    // checked. Do not merge someone else's short-lived grant or deadline.
    return true;
  } catch (error) {
    if (error instanceof HttpError && [404, 409, 412, 422].includes(error.status)) return false;
    throw error;
  }
}

async function propose(ctx: CoordinationContext, input: Propose, replay?: CommandResult) {
  const issue = replay ? await ctx.issue(input.issueId, true) : await lockPlanIssue(ctx, input.issueId, false);
  const card = await lockCard(ctx, issue.id);
  if (replay) {
    const [row] = await ctx.tx.select().from(proposals).where(byId(ctx, replay.targetId));
    if (!row || row.issueId !== issue.id || row.proposerUserId !== ctx.userId ||
        (row.impact.hasPendingConflict && ctx.role !== "owner") ||
        !sameGeneration(row.generations, ctx.member) ||
        !canPropose(ctx.member, issue, row.kind === "create" ? undefined : card)) throw invisible();
    if (card) assertManagement(ctx, card, ctx.member);
    else await assertUnbound(ctx, issue.id);
    return replay;
  }
  const { frozen, digest } = await freeze(ctx, issue, card, {
    id: randomUUID(), goalId: input.goalId.toLowerCase(), kind: input.kind, expectedVersion: input.expectedVersion,
    reason: input.reason, spec: input.spec, createdAt: await ctx.now(), expiresAt: new Date(input.expiresAt),
    proposerUserId: ctx.userId, approverUserId: input.approverUserId,
  }, input.acknowledgeConflict === true);
  // A scoped trigger retires objectively stale claims, including those an
  // applicant cannot read. Only the unique index arbitrates a live collision.
  const [created] = await ctx.tx.insert(proposals).values({ ...frozen, updatedAt: frozen.createdAt, digest })
    .onConflictDoNothing().returning({ id: proposals.id });
  if (!created) throw conflict("本卡已有待决定的申请，请先处理或退回");
  return { targetId: frozen.id, version: 1 };
}

async function enact(
  ctx: CoordinationContext, row: Proposal, scope: Record<string, string>, now: Date,
) {
  if (row.kind === "create") {
    await ctx.tx.insert(cards).values({
      companyId: ctx.companyId, issueId: row.issueId, goalId: row.goalId, spec: row.spec!,
      generations: scope, executorUserId: row.spec!.executorUserId, status: "assigned",
    });
    return;
  }
  const update: Partial<typeof cards.$inferInsert> = row.kind === "modify" ? {
    spec: row.spec!, generations: scope, executorUserId: row.spec!.executorUserId, status: "assigned",
    claimedAt: null, delivery: null, decision: null, wait: null, pausedFrom: null, takeover: null,
    followUps: [], progressEvidence: [], lastProgressAt: null, spentBaselineCents: row.impact.spentCents,
  } : { status: row.kind === "complete" ? "completed" : "archived" };
  const [changed] = await ctx.tx.update(cards).set({
    ...update, version: row.expectedVersion + 1, updatedAt: now,
  }).where(and(byIssue(ctx, row.issueId), eq(cards.version, row.expectedVersion))).returning({ id: cards.id });
  if (!changed) throw conflict("卡片已更新，请刷新");
}

async function decide(ctx: CoordinationContext, input: Decide, replay?: CommandResult) {
  if (ctx.role !== "owner") throw invisible();
  const [link] = await ctx.tx.select({ issueId: proposals.issueId }).from(proposals).where(and(
    byId(ctx, input.proposalId), eq(proposals.approverUserId, ctx.userId),
  ));
  if (!link) throw invisible();
  const issue = !replay && input.decision === "approve"
    ? await lockPlanIssue(ctx, link.issueId, true) : await ctx.issue(link.issueId, true);
  const card = await lockCard(ctx, issue.id);
  const [row] = await ctx.tx.select().from(proposals).where(byId(ctx, input.proposalId)).for("update");
  if (!row || row.issueId !== issue.id || !canSign(ctx.member, row)) throw invisible();
  if (card) assertManagement(ctx, card, ctx.member);
  else await assertUnbound(ctx, issue.id);
  if (replay) {
    if (replay.targetId !== row.id) throw invisible();
    return replay;
  }
  checkSignature(ctx.member, row, input, await ctx.now());
  ctx.validUntil(row.expiresAt);
  let scope: Record<string, string> | undefined;
  if (input.decision === "approve") {
    if (!(await proposalBlocks(ctx, row.id))) throw conflict("申请依据已失效，请重新发起");
    if (row.impact.hasPendingConflict) requireSubstance(input.reason);
    scope = await revalidate(ctx, issue, card, row);
  }
  const now = await ctx.now();
  const [changed] = await ctx.tx.update(proposals).set({
    status: scope ? "approved" : "returned", decisionReason: input.reason,
    decidedAt: now, updatedAt: now, version: row.version + 1,
  }).where(and(byId(ctx, row.id), eq(proposals.version, row.version), eq(proposals.status, "pending")))
    .returning({ version: proposals.version });
  if (!changed) throw conflict("申请已处理，请刷新");
  if (scope) await enact(ctx, row, scope, now);
  return { targetId: row.id, version: changed.version };
}

export async function plansCommand(
  ctx: CoordinationContext, command: CoordinationCommand, replay?: CommandResult,
): Promise<CommandResult | null> {
  switch (command.action) {
    case "propose": return propose(ctx, command, replay);
    case "decideProposal": return decide(ctx, command, replay);
    case "submit":
    case "review": return recordDelivery(ctx, command, replay);
    default: return null;
  }
}
