import { and, asc, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import {
  agents, authUsers, companyMemberships, goals, issues, quoteGrants, quoteLines, quotes,
} from "@paperclipai/db";
import { getAgentWorkEligibility, type CoordinationBoard, type CoordinationCardDetail, type CoordinationItem } from "@paperclipai/shared";
import { HttpError } from "../../errors.js";
import { issuePrivacyMode } from "../authorization.js";
import {
  activeHumanMembership, checkIssue, currentAuthority, grantForUser, issueFields, readableBoardIssues, type BoardIssue,
} from "../quote-access.js";
import type { ProjectionContext } from "./access.js";
import { canManageBindings } from "./binding-policy.js";
import { ordinaryAgent } from "../../lib/ordinary-agent.js";
import { bindingsBoard } from "./bindings.js";
import { invisible, type CoordinationContext } from "./context.js";
import { plansBoard, plansDetail } from "./plans.js";
import { privateBoard, privateFacts } from "./private.js";
import { responsibilityBoard, responsibilityDetail } from "./responsibility.js";

type Option = CoordinationBoard["issues"][number];
type Plans = Pick<CoordinationBoard, "cards" | "proposals">;

async function directory(ctx: CoordinationContext) {
  // Same company user-directory scope as the native picker. Do not fetch
  // email, account settings, Agent configuration, or membership generations.
  const members = await ctx.tx.select({
    userId: authUsers.id, name: authUsers.name,
    canApprove: sql<boolean>`${companyMemberships.membershipRole} = 'owner'`,
  }).from(companyMemberships).innerJoin(authUsers, eq(authUsers.id, companyMemberships.principalId))
    .where(and(eq(companyMemberships.companyId, ctx.companyId), activeHumanMembership(),
      ne(companyMemberships.membershipRole, "viewer"), ne(authUsers.id, "local-board")))
    .orderBy(asc(authUsers.name), asc(authUsers.id));
  const rows = await ctx.tx.select({
    id: agents.id, companyId: agents.companyId, name: agents.name, status: agents.status,
    reportsTo: agents.reportsTo, lifecycleState: agents.lifecycleState,
  }).from(agents).where(and(eq(agents.companyId, ctx.companyId), ordinaryAgent()))
    .orderBy(asc(agents.name), asc(agents.id));
  return {
    members,
    agents: rows.filter((row) => row.lifecycleState === "ready" && ["active", "idle", "running"].includes(row.status)
      && getAgentWorkEligibility({ agent: row, agents: rows }).invokable).map(({ id, name }) => ({ id, name })),
  };
}

const optionFields = {
  ...issueFields, identifier: issues.identifier, title: issues.title, grantExpiry: quoteGrants.expiresAt,
};

async function visibleOption(ctx: ProjectionContext, row: BoardIssue & { grantExpiry: Date | null }) {
  // Shadow/off use only personal conversation privacy in the SQL filter.
  // A private picker must still enforce the complete native ACL.
  if (issuePrivacyMode() !== "enforce") {
    try { await checkIssue(ctx.tx, row, ctx.member, false); }
    catch (error) {
      if (error instanceof HttpError && error.status === 404) return false;
      throw error;
    }
  }
  if (ctx.role !== "owner") ctx.validUntil(row.grantExpiry, true);
  ctx.trackVisibleIssue(row.id);
  return true;
}

// Binding authority is independent of participation. Do not query card state,
// Goals or quote lines here, even when the viewer also manages plans.
async function bindingOptions(ctx: ProjectionContext): Promise<CoordinationBoard["bindingIssues"]> {
  const { companyId, member, tx } = ctx;
  if (!canManageBindings(member)) return [];
  const rows = await tx.select(optionFields).from(issues)
    .leftJoin(quotes, and(eq(quotes.companyId, issues.companyId), eq(quotes.issueId, issues.id)))
    .leftJoin(quoteGrants, grantForUser(member))
    .where(and(await readableBoardIssues(tx, companyId, member), or(isNull(quotes.id), currentAuthority(tx, member))))
    .orderBy(desc(issues.updatedAt), asc(issues.id));
  const options = [];
  for (const row of rows) {
    if (await visibleOption(ctx, row)) options.push({ id: row.id, identifier: row.identifier, title: row.title });
  }
  return options;
}

// A Goal does not grant access to any card. Include already authorized cards
// and proposals, plus open native tasks this member can propose for creation.
async function issueOptions(ctx: ProjectionContext, plans: Plans) {
  const { companyId, member, tx } = ctx;
  const linked = [...new Set([...plans.cards, ...plans.proposals].map((row) => row.issueId))];
  const candidate = member.role === "viewer" ? sql`false` : and(
    inArray(issues.status, ["backlog", "todo", "in_progress", "in_review", "blocked"]),
    isNull(issues.checkoutRunId), isNull(issues.executionRunId), isNull(issues.claimTokenHash),
    member.role === "owner" ? undefined :
      sql`coalesce(${issues.responsibleUserId}, ${issues.assigneeUserId}, ${issues.createdByUserId}) = ${member.userId}`,
    // RLS can hide an existing card. Only an explicit negative permits a new one.
    sql`coordination.has_card(${issues.companyId}, ${issues.id}) is false`,
  );

  // Match P1 list visibility in one query. Correlate on both keys and project
  // stable input references only, never SKU, prices, evidence or customer.
  const rows = await tx.select({
    ...optionFields, goalId: issues.goalId, quoteStatus: quotes.status,
    lines: sql<Option["quoteLines"]>`case when ${quotes.id} is null then null else (
      select json_agg(json_build_object(
        'id', ${quoteLines.id}, 'lineNo', ${quoteLines.lineNo}, 'version', ${quoteLines.version}
      ) order by ${quoteLines.lineNo})
      from ${quoteLines} where ${quoteLines.companyId} = ${quotes.companyId} and ${quoteLines.quoteId} = ${quotes.id}
    ) end`,
  }).from(issues)
    .leftJoin(quotes, and(eq(quotes.companyId, issues.companyId), eq(quotes.issueId, issues.id)))
    .leftJoin(quoteGrants, grantForUser(member))
    .where(and(
      await readableBoardIssues(tx, companyId, member),
      or(linked.length ? inArray(issues.id, linked) : undefined, candidate),
      or(isNull(quotes.id), currentAuthority(tx, member)),
    )).orderBy(desc(issues.updatedAt), asc(issues.id));
  const visible: Option[] = [];
  for (const row of rows) {
    if (!await visibleOption(ctx, row)) continue;
    visible.push({
      id: row.id, identifier: row.identifier, title: row.title, goalId: row.goalId, quoteLines: row.lines,
      quoteFinalized: row.quoteStatus === null ? null : row.quoteStatus === "finalized",
    });
  }
  const ids = new Set(visible.map((row) => row.id));
  if (linked.some((id) => !ids.has(id))) throw invisible();
  return visible;
}

async function goalOptions(ctx: CoordinationContext, plans: Plans, options: Option[]) {
  const selected = new Set([...plans.cards, ...plans.proposals].map((row) => row.goalId));
  for (const issue of options) {
    if (issue.goalId) selected.add(issue.goalId);
  }
  // The native Goal picker must also work before the first task exists.
  return ctx.tx.select({ id: goals.id, title: goals.title, status: goals.status }).from(goals).where(and(
    eq(goals.companyId, ctx.companyId),
    or(inArray(goals.id, [...selected]), ctx.role !== "viewer" ? inArray(goals.status, ["active", "planned"]) : undefined),
  )).orderBy(asc(goals.title), asc(goals.id));
}

type ProposalReminder = Pick<CoordinationBoard["proposals"][number],
  "id" | "issueId" | "expiresAt" | "status" | "approverUserId" | "proposerUserId" | "canDecide" | "canReturn">;

export function proposalItems(userId: string, proposals: ProposalReminder[]) {
  const todo: CoordinationItem[] = [];
  const waiting: CoordinationItem[] = [];
  for (const proposal of proposals) {
    const pending = proposal.status === "pending";
    const returnOnly = proposal.status === "superseded" && proposal.canReturn;
    if (!pending && !returnOnly) continue;
    const item = {
      issueId: proposal.issueId, targetId: proposal.id, dueAt: proposal.expiresAt, kind: "approval" as const,
    };
    if ((proposal.canDecide || proposal.canReturn) && proposal.approverUserId === userId) todo.push(item);
    else if (pending && proposal.proposerUserId === userId) waiting.push(item);
  }
  return { todo, waiting };
}

export async function dashboard(ctx: ProjectionContext): Promise<CoordinationBoard> {
  const plans = await plansBoard(ctx);
  const participating = plans.cards.filter((card) => !card.managementOnly);
  const bindings = await bindingsBoard(ctx);
  const responsibility = await responsibilityBoard(ctx, participating);
  // Proposal deadlines govern decisions, never the reader's authorization.
  const approvals = proposalItems(ctx.userId, plans.proposals);
  const roles: CoordinationBoard["roles"] = [];
  if (ctx.role === "owner" || ctx.role === "admin") roles.push(ctx.role);
  if (bindings.some((b) => b.userId === ctx.userId && b.role === "supervisor")) roles.push("supervisor");
  if (ctx.role !== "viewer") roles.push("employee");
  const people = await directory(ctx);
  const options = await issueOptions(ctx, plans);
  const bindingIssues = await bindingOptions(ctx);
  const facts = await privateBoard(ctx, participating, options);
  const goals = await goalOptions(ctx, plans, options);
  return {
    companyId: ctx.companyId, userId: ctx.userId, viewerRevision: ctx.viewerRevision,
    accessExpiresAt: ctx.accessExpiresAt, roles, canBind: canManageBindings(ctx.member),
    canPropose: ctx.role !== "viewer", ...people, goals, issues: options, bindingIssues, bindings,
    cards: plans.cards, proposals: plans.proposals,
    todo: [...approvals.todo, ...responsibility.todo, ...facts.todo],
    waiting: [...approvals.waiting, ...responsibility.waiting, ...facts.waiting],
  };
}

export async function cardDetail(ctx: CoordinationContext, issueId: string): Promise<CoordinationCardDetail> {
  // plansDetail locks the native task and establishes card participation first.
  const plan = await plansDetail(ctx, issueId);
  if (plan.managementOnly) return { ...plan, requests: [], facts: [], accessExpiresAt: ctx.accessExpiresAt };
  const { requests } = await responsibilityDetail(ctx, issueId, plan.actions.length > 0);
  const facts = await privateFacts(ctx, issueId, plan.actions.includes("reviewFact"));
  return { ...plan, requests, facts, accessExpiresAt: ctx.accessExpiresAt };
}
