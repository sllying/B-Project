import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import {
  coordinationCards as cards, coordinationDeliveries, coordinationProposals as proposals,
} from "@paperclipai/db";
import type {
  CoordinationAction, CoordinationBoard, CoordinationCard, CoordinationCardDetail, CoordinationProposal,
} from "@paperclipai/shared";
import { checkIssue } from "../quote-access.js";
import { invisible, type BoardIssue, type CoordinationContext } from "./context.js";
import { assertCardAccess, assertUnbound, byIssue, managementOnly, proposalBlocks, visible } from "./plan-access.js";
import { planBlockers } from "./plan-impact.js";
import {
  canPropose, canSign, cumulativeSpend, projectHistory, proposalState, sameGeneration, type PlanCard, type Proposal,
} from "./plan-rules.js";
import { canReviewIssue } from "./private-policy.js";
import { hasPendingConflict } from "./responsibility-read.js";
import { responsibilityActions } from "./responsibility-rules.js";

type PlanDetail = Omit<CoordinationCardDetail, "requests" | "facts" | "accessExpiresAt">;

type IsCurrent = (ctx: CoordinationContext, issue: BoardIssue, card: PlanCard | undefined, row: Proposal) => Promise<boolean>;
type Access = { write: boolean; managementOnly: boolean; hasPendingConflict: boolean };

function actions(ctx: CoordinationContext, issue: BoardIssue, card: PlanCard, access: Access): CoordinationAction[] {
  const { write, managementOnly, hasPendingConflict } = access;
  if (!write || card.status === "archived") return [];
  const list: CoordinationAction[] = [];
  if ((!hasPendingConflict || ctx.role === "owner") && canPropose(ctx.member, issue, card)) list.push("propose");
  if (managementOnly || card.status === "completed" || issue.status === "cancelled" ||
      !sameGeneration(card.generations, ctx.member)) return list;
  const busy = Boolean(issue.checkoutRunId || issue.executionRunId || issue.claimTokenHash);
  if (issue.status !== "done") {
    list.push(...responsibilityActions(card, ctx.userId).filter((action) => !busy || action === "takeover"));
    if (!busy && (ctx.userId !== card.spec.ownerUserId || ctx.userId !== card.spec.reviewerUserId)) list.push("proposeFact");
  }
  if (canReviewIssue(issue) && [card.spec.reviewerUserId, card.spec.ownerUserId].includes(ctx.userId)) {
    list.push("reviewFact");
  }
  if (hasPendingConflict) return list;
  if (!busy && card.status === "active" && card.claimedAt && ctx.userId === card.executorUserId) list.push("submit");
  if (!busy && card.status === "submitted" && ctx.userId === card.spec.reviewerUserId) list.push("review");
  return list;
}

function projectCard(ctx: CoordinationContext, issue: BoardIssue, card: PlanCard, access: Access): CoordinationCard {
  const { managementOnly } = access;
  return {
    managementOnly,
    id: card.id, issueId: card.issueId, goalId: card.goalId, status: card.status,
    version: card.version, createdAt: card.createdAt.toISOString(),
    claimedAt: managementOnly ? null : card.claimedAt?.toISOString() ?? null,
    executorUserId: card.executorUserId, ownerUserId: card.spec.ownerUserId, reviewerUserId: card.spec.reviewerUserId,
    lastProgressAt: managementOnly ? null : card.lastProgressAt?.toISOString() ?? null,
    nextCheckinAt: managementOnly ? card.spec.nextCheckinAt : card.wait?.nextCheckinAt ?? card.spec.nextCheckinAt,
    finalDeadlineAt: card.spec.finalDeadlineAt,
    actions: actions(ctx, issue, card, access),
  };
}

// A dependency can belong to a different project or a narrower business
// audience. Never use mere membership in the company's issue list as a grant.
function visibleReferences(ctx: CoordinationContext) {
  const allowed = new Map<string, boolean>();
  return async (ids: string[]) => {
    for (const id of ids) {
      if (allowed.has(id)) continue;
      const permitted = await visible(async () => {
        const probe = ctx.fork();
        await probe.issue(id);
        const [linked] = await ctx.tx.select().from(cards).where(byIssue(ctx, id)).for("share");
        if (linked) await assertCardAccess(probe, linked, ctx.member);
        else await assertUnbound(probe, id);
        probe.accept();
        return true;
      });
      allowed.set(id, Boolean(permitted));
    }
    return ids.filter((id) => allowed.get(id));
  };
}

async function projectProposal(
  ctx: CoordinationContext, row: Proposal, issue: BoardIssue, card: PlanCard | undefined,
  access: Access, now: Date, filter: ReturnType<typeof visibleReferences>, isCurrent: IsCurrent,
): Promise<CoordinationProposal | undefined> {
  const signer = canSign(ctx.member, row);
  const author = row.proposerUserId === ctx.userId && canPropose(ctx.member, issue, card);
  if ((!signer && !author) || !sameGeneration(row.generations, ctx.member)) return;
  if (row.impact.hasPendingConflict && ctx.role !== "owner") return;
  const pending = row.status === "pending" && row.expiresAt > now;
  if (access.managementOnly && !pending) return;
  const blocksResubmission = pending && await visible(() => proposalBlocks(ctx, row.id));
  if (blocksResubmission === undefined) return;
  const current = blocksResubmission && await isCurrent(ctx, issue, card, row);
  const state = proposalState(row, now, { current, blocksResubmission, signerCanWrite: signer && access.write });
  // Only current proposals augment the signed native blockers with currently
  // visible business blockers. Never sign a viewer-specific set of card IDs.
  const blockers = current ? await planBlockers(ctx, issue.id) : row.impact.blockers;
  return {
    id: row.id, version: row.version, createdAt: row.createdAt.toISOString(), kind: row.kind,
    issueId: row.issueId, goalId: row.goalId, expectedVersion: row.expectedVersion, issueVersion: row.issueVersion,
    beforeSpec: row.beforeSpec, spec: row.spec, digest: row.digest, reason: row.reason,
    proposerUserId: row.proposerUserId, approverUserId: row.approverUserId,
    ...state, decisionReason: row.decisionReason, decidedAt: row.decidedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt.toISOString(),
    impact: {
      ...row.impact, dependencies: await filter(row.impact.dependencies), blockers: await filter(blockers),
    },
  };
}

function ownProposals(ctx: CoordinationContext) {
  return and(eq(proposals.companyId, ctx.companyId), or(eq(proposals.proposerUserId, ctx.userId),
    eq(proposals.approverUserId, ctx.userId)), sql`${proposals.generations} ->> ${ctx.userId}::text = ${ctx.generation}`);
}

async function readPlan(ctx: CoordinationContext, id: string) {
  const issue = await ctx.issue(id);
  const [card] = await ctx.tx.select().from(cards).where(byIssue(ctx, issue.id)).for("share");
  if (!card) await assertUnbound(ctx, issue.id);
  const limited = card ? await managementOnly(ctx, card) : false;
  const write = ctx.role !== "viewer" && Boolean(await visible(async () => {
    await checkIssue(ctx.tx, issue, ctx.member, true);
    return true;
  }));
  if (limited && !write) throw invisible();
  const access = {
    write, managementOnly: limited, hasPendingConflict: card ? await hasPendingConflict(ctx, issue.id) : false,
  };
  return { issue, card, access };
}

export async function plansBoard(ctx: CoordinationContext, isCurrent: IsCurrent): Promise<Pick<CoordinationBoard, "cards" | "proposals">> {
  const board: Pick<CoordinationBoard, "cards" | "proposals"> = { cards: [], proposals: [] };
  const filter = visibleReferences(ctx);
  // Discover IDs only. Lock the Issue first, then reread the current scope.
  const candidates = await ctx.tx.select({ id: cards.issueId }).from(cards).where(and(
    eq(cards.companyId, ctx.companyId),
    ctx.role === "owner" ? undefined : sql`${cards.generations} ->> ${ctx.userId}::text = ${ctx.generation}`,
  ));
  const proposed = await ctx.tx.selectDistinct({ id: proposals.issueId }).from(proposals).where(ownProposals(ctx));
  const plans = new Map<string, Awaited<ReturnType<typeof readPlan>> & { accept: () => void }>();
  const projected = new Set<string>();
  for (const id of [...new Set([...candidates, ...proposed].map((r) => r.id))].sort()) {
    const probe = ctx.fork();
    const plan = await visible(() => readPlan(probe, id));
    if (!plan) continue;
    const { issue, card, access } = plan;
    plans.set(id, { ...plan, accept: () => probe.accept() });
    if (card) {
      board.cards.push(projectCard(ctx, issue, card, access));
      projected.add(id);
      probe.accept();
    }
  }
  const ids = proposed.map((row) => row.id).filter((id) => plans.has(id));
  if (!ids.length) return board;
  const rows = await ctx.tx.select().from(proposals).where(and(ownProposals(ctx), inArray(proposals.issueId, ids)))
    .orderBy(desc(proposals.createdAt));
  const now = await ctx.now();
  for (const row of rows) {
    const { issue, card, access, accept } = plans.get(row.issueId)!;
    const projection = await projectProposal(ctx, row, issue, card, access, now, filter, isCurrent);
    if (!projection) continue;
    if (!projected.has(row.issueId)) {
      projected.add(row.issueId);
      accept();
    }
    board.proposals.push(projection);
  }
  return board;
}

export async function plansDetail(ctx: CoordinationContext, issueId: string, isCurrent: IsCurrent): Promise<PlanDetail> {
  const { issue, card, access } = await readPlan(ctx, issueId);
  if (!card) throw invisible();
  const filter = visibleReferences(ctx);
  const now = await ctx.now();
  const changes = await ctx.tx.select().from(proposals).where(and(ownProposals(ctx), eq(proposals.issueId, issue.id)))
    .orderBy(desc(proposals.createdAt));
  const decisions: CoordinationProposal[] = [];
  for (const row of changes) {
    const projection = await projectProposal(ctx, row, issue, card, access, now, filter, isCurrent);
    if (projection) decisions.push(projection);
  }
  const limited = access.managementOnly;
  const events = limited ? [] : await ctx.tx.select().from(coordinationDeliveries).where(and(
    eq(coordinationDeliveries.companyId, ctx.companyId), eq(coordinationDeliveries.issueId, issue.id),
  )).orderBy(coordinationDeliveries.cardVersion);
  return {
    ...projectCard(ctx, issue, card, access), spec: card.spec,
    spentBaselineCents: limited ? cumulativeSpend(card) : card.spentBaselineCents,
    hasPendingConflict: access.hasPendingConflict,
    ...projectHistory(events, ctx.member, card.firstDecision), delivery: limited ? null : card.delivery,
    decision: limited ? null : card.decision, wait: limited ? null : card.wait,
    takeover: limited ? null : card.takeover, pausedFrom: limited ? null : card.pausedFrom,
    followUps: limited ? [] : card.followUps,
    blockers: await filter(await planBlockers(ctx, issue.id)), proposals: decisions,
  };
}
