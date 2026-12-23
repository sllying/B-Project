import { and, eq, inArray, or, sql } from "drizzle-orm";
import {
  approvals, coordinationCards, executionWorkspaces, goals, heartbeatRuns, issueApprovals, issueRelations, issues,
  issueThreadInteractions, issueTreeHoldMembers, issueTreeHolds, quotes, toolActionRequests, workspaceOperations,
} from "@paperclipai/db";
import type { CoordinationImpact, CoordinationKind } from "@paperclipai/shared";
import { conflict } from "../../errors.js";
import { listIssueDependencyReadinessMap } from "../issues.js";
import { invisible, type BoardIssue, type CoordinationContext } from "./context.js";
import { dependencySatisfied, planDigest } from "./plan-rules.js";

function upstream(ctx: CoordinationContext, issueId: string) {
  return and(eq(issueRelations.companyId, ctx.companyId), eq(issueRelations.type, "blocks"),
    eq(issueRelations.relatedIssueId, issueId));
}

// Discover only IDs, then take source SHARE locks in UUID order on either
// side of the target write lock. No generic task is claimed or mutated.
export async function lockPlanIssue(ctx: CoordinationContext, id: string, approving: boolean) {
  const { tx, companyId } = ctx;
  const issueId = id.toLowerCase();
  const links = await tx.select({ id: issueRelations.issueId }).from(issueRelations).where(and(
    upstream(ctx, issueId), sql`coordination.visible_issue(${companyId}::uuid, ${issueId}::uuid) is true`,
  )).orderBy(issueRelations.issueId);
  const lockSources = async (ids: string[]) => ids.length ? tx.select({
    id: issues.id, status: issues.status, workspace: issues.executionWorkspaceId,
  }).from(issues).where(and(eq(issues.companyId, companyId), inArray(issues.id, ids)))
    .orderBy(issues.id).for("share") : [];
  const before = await lockSources(links.map((r) => r.id).filter((key) => key < issueId));
  const issue = await ctx.issue(issueId, true);
  const after = await lockSources(links.map((r) => r.id).filter((key) => key > issueId));
  const sources = [...before, ...after];
  const locked = await tx.select({ id: issueRelations.issueId }).from(issueRelations)
    .where(upstream(ctx, issueId)).orderBy(issueRelations.issueId).for("share");
  if (sources.length !== locked.length || sources.some((row, i) => row.id !== locked[i].id)) {
    throw conflict("工单依赖已变化，请刷新后核对");
  }
  const workspaces = sources.flatMap((row) => row.status === "done" && row.workspace ? [row.workspace] : []);
  if (workspaces.length) {
    // At approval only, also serialize new operations via their workspace FK.
    await tx.select({ id: executionWorkspaces.id }).from(executionWorkspaces)
      .where(and(eq(executionWorkspaces.companyId, companyId), inArray(executionWorkspaces.id, workspaces)))
      .orderBy(executionWorkspaces.id).for(approving ? "update" : "share");
    await tx.select({ id: workspaceOperations.id }).from(workspaceOperations).where(and(
      eq(workspaceOperations.companyId, companyId), inArray(workspaceOperations.executionWorkspaceId, workspaces),
    )).orderBy(workspaceOperations.id).for("share");
  }
  return issue;
}

async function nativeReadiness(ctx: CoordinationContext, issueId: string) {
  const readiness = (await listIssueDependencyReadinessMap(ctx.tx, ctx.companyId, [issueId])).get(issueId);
  if (!readiness) throw conflict("无法核实工单依赖");
  return readiness;
}

// Only projections may use the RLS-filtered card list. Authorization uses
// native readiness and the all-audiences boolean guard below.
export async function planBlockers(ctx: CoordinationContext, issueId: string) {
  const { tx, companyId } = ctx;
  const readiness = await nativeReadiness(ctx, issueId);
  const unresolved = new Set(readiness.unresolvedBlockerIssueIds);
  if (readiness.blockerIssueIds.length) {
    const linked = await tx.select({
      id: coordinationCards.issueId, status: coordinationCards.status, completedAt: coordinationCards.completedAt,
      nativeStatus: issues.status,
    }).from(coordinationCards).innerJoin(issues, and(
      eq(issues.companyId, coordinationCards.companyId), eq(issues.id, coordinationCards.issueId),
    )).where(and(eq(coordinationCards.companyId, companyId), inArray(coordinationCards.issueId, readiness.blockerIssueIds)));
    for (const row of linked) if (!dependencySatisfied(row, row.nativeStatus)) unresolved.add(row.id);
  }
  return [...unresolved].sort();
}

async function nativeWork(ctx: CoordinationContext, issue: BoardIssue) {
  const { tx, companyId } = ctx;
  const id = issue.id;
  // Foreign keys serialize new child records with the issue lock. Take shared
  // locks on existing open work. Never load tool arguments or approval payloads.
  const [work] = await tx.select({
    running: sql<boolean>`exists (${tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.issueId, id),
      inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"]),
    )).for("share")})`,
    interaction: sql<boolean>`exists (${tx.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions).where(and(
      eq(issueThreadInteractions.companyId, companyId), eq(issueThreadInteractions.issueId, id),
      eq(issueThreadInteractions.status, "pending"),
    )).for("share")})`,
    approval: sql<boolean>`exists (${tx.select({ id: approvals.id }).from(issueApprovals)
      .innerJoin(approvals, eq(approvals.id, issueApprovals.approvalId)).where(and(
        eq(issueApprovals.companyId, companyId), eq(approvals.companyId, companyId), eq(issueApprovals.issueId, id),
        inArray(approvals.status, ["pending", "revision_requested"]),
      )).for("share")})`,
    held: sql<boolean>`exists (${tx.select({ id: issueTreeHolds.id }).from(issueTreeHoldMembers)
      .innerJoin(issueTreeHolds, eq(issueTreeHoldMembers.holdId, issueTreeHolds.id)).where(and(
        eq(issueTreeHoldMembers.companyId, companyId), eq(issueTreeHolds.companyId, companyId),
        eq(issueTreeHoldMembers.issueId, id), eq(issueTreeHoldMembers.skipped, false), eq(issueTreeHolds.status, "active"),
      )).for("share")})`,
  }).from(issues).where(and(eq(issues.companyId, companyId), eq(issues.id, id)));
  if (!work) throw invisible();
  const tools = await tx.select({ status: toolActionRequests.status }).from(toolActionRequests).where(and(
    eq(toolActionRequests.companyId, companyId), eq(toolActionRequests.issueId, id),
    inArray(toolActionRequests.status, ["pending", "approved", "executing", "executed"]),
  )).for("share");
  return {
    inFlight: Boolean(issue.checkoutRunId || issue.executionRunId || issue.claimTokenHash ||
      Object.values(work).some(Boolean) || tools.some((tool) => tool.status !== "executed")),
    executedActions: tools.filter((tool) => tool.status === "executed").length,
  };
}

export async function inspectImpact(
  ctx: CoordinationContext, issue: BoardIssue, goalId: string, kind: CoordinationKind, spentCents: number,
  hasPendingConflict: boolean,
) {
  const { tx, companyId } = ctx;
  const [goal] = await tx.select({ updatedAt: goals.updatedAt, status: goals.status }).from(goals)
    .where(and(eq(goals.companyId, companyId), eq(goals.id, goalId))).for("share");
  if (!goal) throw invisible();
  if (kind !== "delete" && issue.goalId && issue.goalId !== goalId) throw conflict("工单与计划目标不一致");
  if ((kind === "create" || kind === "modify") && !["active", "planned"].includes(goal.status)) {
    throw conflict("请先在原生目标中确认目标可用");
  }

  const edges = await tx.select({
    id: issueRelations.id, from: issueRelations.issueId, to: issueRelations.relatedIssueId, updatedAt: issueRelations.updatedAt,
    sourceVersion: issues.statusVersion, sourceStatus: issues.status, workspace: issues.executionWorkspaceId,
  }).from(issueRelations).innerJoin(issues, and(
    eq(issues.companyId, issueRelations.companyId), eq(issues.id, issueRelations.issueId),
  )).where(and(eq(issueRelations.companyId, companyId), eq(issueRelations.type, "blocks"),
    or(eq(issueRelations.issueId, issue.id), eq(issueRelations.relatedIssueId, issue.id))))
    .orderBy(issueRelations.id).for("share", { of: issueRelations });
  const readiness = await nativeReadiness(ctx, issue.id);
  const blocked = await openDependencies(ctx, issue.id);
  // P1's deferred quote_finalization trigger verifies every signed line and
  // the human's finalize receipt. Only the public header is needed here.
  const [quote] = await tx.select({ version: quotes.version, status: quotes.status }).from(quotes)
    .where(and(eq(quotes.companyId, companyId), eq(quotes.issueId, issue.id))).for("share");
  const work = await nativeWork(ctx, issue);
  const impact: CoordinationImpact = {
    goalUpdatedAt: goal.updatedAt.toISOString(), issueUpdatedAt: issue.updatedAt.toISOString(),
    dependencies: edges.filter((edge) => edge.from === issue.id).map((edge) => edge.to).sort(),
    blockers: readiness.unresolvedBlockerIssueIds.sort(), spentCents, hasPendingConflict,
    quoteVersion: quote?.version ?? null, quoteFinalized: quote ? quote.status === "finalized" : null,
    ...work,
  };
  return { impact, blocked, dependencyVersion: planDigest({ edges, blocked, goalStatus: goal.status }) };
}

export async function openDependencies(ctx: CoordinationContext, issueId: string) {
  // The Issue and blocker sources have already been locked. A business card
  // that RLS hides from the approver still prevents completion.
  const [guard] = await ctx.tx.execute<{ blocked: boolean | null }>(
    sql`select coordination.has_open_dependencies(${ctx.companyId}::uuid, ${issueId}::uuid) as blocked`,
  );
  if (typeof guard?.blocked !== "boolean") throw invisible();
  return guard.blocked;
}
