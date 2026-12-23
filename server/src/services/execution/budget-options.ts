import { and, asc, eq, inArray, isNull, ne } from "drizzle-orm";
import {
  authUsers, companies, companyMemberships, coordinationCards, goals, issues, projects,
} from "@paperclipai/db";
import type { ExecutionBoard } from "@paperclipai/shared";
import { z } from "zod";
import { canActorReadProjectPrivacy, issuePrivacyMode, projectReadSqlCondition } from "../authorization.js";
import { invisible, type CoordinationContext } from "../coordination/context.js";
import { assertUnbound, visible } from "../coordination/plan-access.js";
import { checkIssue } from "../quote-access.js";
import { executionAccess } from "./access.js";
import type { BudgetScope } from "./budget-policy.js";
import { budgetRoots } from "./budget-scopes.js";
import { seatHandoffs } from "./seat-policy.js";

type Option = ExecutionBoard["budgetOptions"][number];
const roleLabels = new Map([
  ["owner", "企业所有者"], ["admin", "管理员"], ["operator", "操作员"], ["member", "成员"],
]);

async function people(ctx: CoordinationContext, target?: BudgetScope) {
  const { tx, companyId } = ctx;
  const query = tx.select({
    userId: authUsers.id, id: companyMemberships.id, name: authUsers.name, role: companyMemberships.membershipRole,
  }).from(companyMemberships).innerJoin(authUsers, eq(authUsers.id, companyMemberships.principalId))
    .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.status, "active"), ne(authUsers.id, "local-board"),
      target?.scope === "member" ? eq(companyMemberships.id, target.scopeId) : undefined,
      target?.scope === "role" ? eq(companyMemberships.membershipRole, target.scopeId) : undefined))
    .orderBy(asc(companyMemberships.id));
  const rows = await (target ? query.for("share") : query);
  const eligible = rows.filter(row => row.role && roleLabels.has(row.role));
  const roles = new Set(eligible.map(row => row.role));
  const options: Option[] = eligible.map(row => ({ scope: "member", scopeId: row.id, label: row.name.trim() || row.id }));
  for (const [scopeId, label] of roleLabels) if (roles.has(scopeId)) options.push({ scope: "role", scopeId, label });
  return { members: rows.map(({ userId, name }) => ({ userId, name })), options };
}

// These are native projects eligible for attribution, not an inference
// about where a user works. Only the subscription can supply that mapping.
async function departments(ctx: CoordinationContext, target?: BudgetScope) {
  const actor = { type: "board", userId: ctx.userId, source: "session", ignoreInstanceAdmin: true } as const;
  const query = ctx.tx.select({
    id: projects.id, companyId: projects.companyId, name: projects.name, visibility: projects.visibility,
  }).from(projects).where(and(
    eq(projects.companyId, ctx.companyId), isNull(projects.archivedAt), isNull(projects.personalOwnerUserId),
    await projectReadSqlCondition(ctx.tx, actor), target && eq(projects.id, target.scopeId),
  )).orderBy(asc(projects.id));
  const rows = await (target ? query.for("share") : query);
  const options: Option[] = [];
  for (const row of rows) {
    if (row.visibility !== "open" && issuePrivacyMode() !== "enforce" &&
        !await canActorReadProjectPrivacy(ctx.tx, actor, row)) continue;
    options.push({ scope: "department", scopeId: row.id, label: row.name.trim() || row.id });
  }
  return options;
}

async function taskOptions(ctx: CoordinationContext, work: ReturnType<typeof seatHandoffs>, target?: BudgetScope) {
  const { tx, companyId } = ctx;
  const candidates = await tx.select({ id: coordinationCards.issueId }).from(coordinationCards)
    .where(and(eq(coordinationCards.companyId, companyId),
      target?.scope === "task" ? eq(coordinationCards.issueId, target.scopeId) : undefined,
      target?.scope === "goal" ? eq(coordinationCards.goalId, target.scopeId) : undefined))
    .orderBy(asc(coordinationCards.issueId));
  const linked = new Map<string, string>();
  const grouped = target?.scope === "group"
    ? await budgetRoots(tx, companyId, candidates.map(row => row.id)) : null;
  // Mirror the P2 directory's isolation of failed probes. Neither the
  // existence of a budget nor the management fallback grants card access.
  for (const { id } of candidates) {
    if (grouped && grouped.get(id) !== target?.scopeId) continue;
    const probe = ctx.fork();
    const access = await visible(() => executionAccess(probe, id, false));
    if (!access) continue;
    probe.accept();
    const { card } = access;
    linked.set(id, card.goalId);
    if (!target && card.status !== "completed" && card.status !== "archived") {
      work.track(card.spec.agentId, card.spec.ownerUserId, card.executorUserId,
        card.spec.reviewerUserId, card.wait?.responsibleUserId);
    }
    if (target?.scope === "goal" && card.goalId === target.scopeId) break;
  }
  const options: Option[] = [];
  if (!linked.size) return options;
  if (!target || target.scope === "goal") {
    const rows = await tx.select({ id: goals.id, title: goals.title }).from(goals)
      .where(and(eq(goals.companyId, companyId), inArray(goals.id, [...new Set(linked.values())])))
      .orderBy(asc(goals.id));
    for (const row of rows) options.push({ scope: "goal", scopeId: row.id, label: row.title.trim() || row.id });
    if (target) return options;
  }

  const roots = new Set<string>();
  if (!target || target.scope === "group") {
    const byIssue = await budgetRoots(tx, companyId, [...linked.keys()]);
    for (const id of new Set(byIssue.values())) {
      if (target && target.scopeId !== id) continue;
      if (!linked.has(id)) {
        // A parent can be a native issue without a P2 card. It may also
        // be private or have a card hidden by RLS. Check independently.
        const probe = ctx.fork();
        if (!await visible(async () => {
          const root = await probe.issue(id);
          if (root.parentId) throw invisible();
          await checkIssue(tx, root, ctx.member, true);
          await assertUnbound(probe, id);
          return true;
        })) continue;
        probe.accept();
      }
      roots.add(id);
    }
  }
  const ids = new Set([...linked.keys(), ...roots]);
  const rows = await tx.select({ id: issues.id, identifier: issues.identifier }).from(issues)
    .where(and(eq(issues.companyId, companyId), inArray(issues.id, [...ids]))).orderBy(asc(issues.id));
  for (const { id, identifier } of rows) {
    const label = identifier?.trim() || id;
    if (linked.has(id)) options.push({ scope: "task", scopeId: id, label });
    if (roots.has(id)) options.push({ scope: "group", scopeId: id, label });
  }
  return options;
}

export async function budgetDirectory(ctx: CoordinationContext, target?: BudgetScope) {
  if (ctx.role !== "owner") throw invisible();
  if (target && target.scope !== "role" && !z.string().uuid().safeParse(target.scopeId).success) throw invisible();
  const budgetOptions: Option[] = [];
  const work = seatHandoffs();
  let members: ExecutionBoard["members"] = [];
  if (!target || target.scope === "company") {
    const [company] = await ctx.tx.select({ name: companies.name }).from(companies).where(eq(companies.id, ctx.companyId));
    if (!company) throw invisible();
    budgetOptions.push({ scope: "company", scopeId: ctx.companyId, label: company.name.trim() || ctx.companyId });
  }
  if (!target || target.scope === "member" || target.scope === "role") {
    const directory = await people(ctx, target);
    members = directory.members;
    budgetOptions.push(...directory.options);
  }
  if (!target || target.scope === "department") budgetOptions.push(...await departments(ctx, target));
  if (!target || ["task", "group", "goal"].includes(target.scope)) {
    budgetOptions.push(...await taskOptions(ctx, work, target));
  }
  if (target && !budgetOptions.some(item => item.scope === target.scope && item.scopeId === target.scopeId)) {
    throw invisible();
  }
  return { budgetOptions, members, work };
}
