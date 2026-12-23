import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import {
  authUsers, companyMemberships as members, coordinationCards as cards, executionSubscriptions as terms,
  issues, projects,
} from "@paperclipai/db";
import { executionUnitsSchema, type ExecutionBlockReason } from "@paperclipai/shared";
import { z } from "zod";
import { activeHumanMembership, type QuoteTx } from "../quote-access.js";
import { capacityBlockers, currentAttribution, executionBudgetScopes, type BudgetScope } from "./budget-policy.js";
import { readEntitlement } from "./entitlement.js";
import { executionCentsSchema } from "./pricing.js";

// Follow the native parent chain in-company only. UNION stops cycles. A
// cycle or missing ancestor yields no root, never a new standalone allowance.
export async function budgetRoots(tx: QuoteTx, companyId: string, issueIds: string[]) {
  if (!issueIds.length) return new Map<string, string>();
  const result = await tx.execute<{ leaf: string; root: string }>(sql`
    with recursive ancestors(leaf, id, parent_id) as (
      select id, id, parent_id from ${issues}
      where company_id = ${companyId}::uuid and ${inArray(issues.id, issueIds)}
      union
      select a.leaf, p.id, p.parent_id from ancestors a
      join ${issues} p on p.company_id = ${companyId}::uuid and p.id = a.parent_id
    )
    select leaf, id as root from ancestors where parent_id is null
  `);
  return new Map(result.map(row => [row.leaf, row.root]));
}

type Resolution = {
  subscriptionId: string | null;
  subscriptionVersion: number | null;
  subscriptionExpiresAt: Date | null;
  initiatorDepartmentId: string | null;
  executorDepartmentId: string | null;
  costDepartmentId: string | null;
  budgetScopes: BudgetScope[];
  blockers: ExecutionBlockReason[];
};

const department = z.string().uuid().toLowerCase();

// Internal only, after the caller has checked the actor, P1 issue and P2
// card. On owner approval userId must remain the authorized executor.
// Preview and admission share this read. Only metering.hold can reserve.
export async function resolveExecutionBudgetScopes(
  tx: QuoteTx, companyId: string, issueId: string, userId: string, maxUnits: bigint, maxCostCents: string,
  mode?: "held",
): Promise<Resolution> {
  const term = await readEntitlement(tx, companyId);
  const base: Resolution = {
    subscriptionId: term.id, subscriptionVersion: term.subscription?.version ?? null,
    subscriptionExpiresAt: term.until,
    initiatorDepartmentId: null, executorDepartmentId: null, costDepartmentId: null,
    budgetScopes: [], blockers: term.blockers,
  };
  if (!term.id || term.blockers.length) return base;
  const [card] = await tx.select({
    goalId: cards.goalId, issueGoal: issues.goalId, costDepartmentId: issues.projectId,
    ownerId: sql<string>`${cards.spec}->>'ownerUserId'`,
    ownerGeneration: sql<string | null>`${cards.generations}->>(${cards.spec}->>'ownerUserId')`,
    executorGeneration: sql<string | null>`${cards.generations}->>${cards.executorUserId}`,
    ownerMapping: sql<string | null>`${terms.terms}->'departmentGenerationByUserId'->>(${cards.spec}->>'ownerUserId')`,
    executorMapping: sql<string | null>`${terms.terms}->'departmentGenerationByUserId'->>${cards.executorUserId}`,
    initiator: sql<string>`${terms.departmentByUserId}->>(${cards.spec}->>'ownerUserId')`,
    executor: sql<string>`${terms.departmentByUserId}->>${cards.executorUserId}`,
  }).from(cards)
    .innerJoin(issues, and(eq(issues.companyId, cards.companyId), eq(issues.id, cards.issueId)))
    .innerJoin(terms, and(eq(terms.companyId, cards.companyId), eq(terms.id, term.id)))
    .where(and(eq(cards.companyId, companyId), eq(cards.issueId, issueId), eq(cards.executorUserId, userId)));
  if (!card || (card.issueGoal && card.issueGoal !== card.goalId)) return { ...base, blockers: ["card"] };

  const people = await tx.select({
    userId: members.principalId, id: members.id, role: members.membershipRole,
    generation: members.quoteAccessGeneration,
  }).from(members).innerJoin(authUsers, eq(authUsers.id, members.principalId))
    .where(and(eq(members.companyId, companyId), activeHumanMembership(),
      ne(members.principalId, "local-board"), inArray(members.principalId, [userId, card.ownerId])));
  const owner = people.find(p => p.userId === card.ownerId);
  const executor = people.find(p => p.userId === userId);
  if (!executor?.role || executor.role === "viewer" ||
      !currentAttribution(owner?.generation, card.ownerGeneration, card.ownerMapping) ||
      !currentAttribution(executor.generation, card.executorGeneration, card.executorMapping)) {
    return { ...base, blockers: ["member"] };
  }

  const initiator = department.safeParse(card.initiator);
  const executing = department.safeParse(card.executor);
  if (!initiator.success || !executing.success || !card.costDepartmentId) return { ...base, blockers: ["budget"] };
  const departments = {
    initiatorDepartmentId: initiator.data, executorDepartmentId: executing.data, costDepartmentId: card.costDepartmentId,
  };
  const distinct = new Set(Object.values(departments));
  const targets = await tx.select({ id: projects.id }).from(projects).where(and(
    eq(projects.companyId, companyId), inArray(projects.id, [...distinct]),
    isNull(projects.archivedAt), isNull(projects.personalOwnerUserId),
  ));
  if (targets.length !== distinct.size) return { ...base, blockers: ["budget"] };
  const rootId = (await budgetRoots(tx, companyId, [issueId])).get(issueId);
  if (!rootId) return { ...base, blockers: ["budget"] };
  const budgetScopes = executionBudgetScopes({
    ...departments, companyId, issueId, rootId, goalId: card.goalId, membershipId: executor.id, role: executor.role,
  });

  // Finishing an already held action must not ask for its headroom twice.
  const resolved = { ...base, ...departments, budgetScopes };
  if (mode === "held") return resolved;
  const risk = executionCentsSchema.safeParse(maxCostCents);
  if (!risk.success || risk.data === "0.0000000") return { ...resolved, blockers: ["risk"] };
  if (maxUnits <= 0n || !executionUnitsSchema.safeParse(maxUnits.toString()).success) {
    return { ...resolved, blockers: ["rate"] };
  }
  const [row] = await tx.execute<{ result: string }>(sql`
    select metering.capacity(${companyId}::uuid, ${JSON.stringify(budgetScopes)}::jsonb,
      ${maxUnits.toString()}::bigint, ${risk.data}::numeric) as result
  `);
  return { ...resolved, blockers: capacityBlockers(row?.result) };
}
