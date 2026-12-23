import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import { agentApiKeys, agents, companies, coordinationBindings as bindings, type Db } from "@paperclipai/db";
import {
  coordinationBindingSchema, getAgentWorkEligibility, type CoordinationBinding, type CoordinationBoard,
  type CoordinationCommand,
} from "@paperclipai/shared";
import { conflict, HttpError, unprocessable } from "../../errors.js";
import { readAgentReportingChain } from "../../lib/agent-reporting-chain.js";
import { ordinaryAgent } from "../../lib/ordinary-agent.js";
import { isPuqiWorkspace } from "../puqi-workspace.js";
import { recordAgentStatusEvent } from "../resource-lifecycle-events.js";
import { canManageBindings, checkBinding, checkCurrentBinding, type Binding } from "./binding-policy.js";
import { assertVersion, invisible, type CommandResult, type CoordinationContext, type Member } from "./context.js";

const agentFields = {
  id: agents.id, companyId: agents.companyId, reportsTo: agents.reportsTo,
  name: agents.name, status: agents.status, lifecycleState: agents.lifecycleState,
};

// Only an original, same-UUID grant owns its underlying headless identity.
// Retain the identity and grant for history, but release the seat before the
// next INSERT fires execution_agent_limit, even without a lifecycle worker.
async function retireDoubles({ tx, companyId }: CoordinationContext, revokedId?: string) {
  const expired = tx.select({ id: bindings.id }).from(bindings).where(and(
    eq(bindings.companyId, companyId), eq(bindings.agentId, bindings.id),
    or(isNotNull(bindings.revokedAt), lte(bindings.expiresAt, sql`clock_timestamp()`)),
  ));
  // Acquire every row in the same order as company-policy before writing.
  // An UPDATE with a sorted subquery alone does not determine lock order.
  const retired = await tx.select({ id: agents.id, status: agents.status }).from(agents).where(and(
    eq(agents.companyId, companyId), revokedId ? eq(agents.id, revokedId) : inArray(agents.id, expired),
    or(ne(agents.status, "terminated"), ne(agents.lifecycleState, "terminated")),
  )).orderBy(asc(agents.id)).for("update");
  if (!retired.length) return;
  const ids = retired.map(row => row.id);
  await tx.update(agents).set({
    status: "terminated", lifecycleState: "terminated", lifecycleVersion: sql`${agents.lifecycleVersion} + 1`,
    lifecycleHolds: [], lifecycleOperation: null, lifecycleError: null,
    pauseReason: null, pausedAt: null, updatedAt: sql`clock_timestamp()`,
  }).where(and(eq(agents.companyId, companyId), inArray(agents.id, ids)));
  await tx.update(agentApiKeys).set({ revokedAt: sql`clock_timestamp()` }).where(and(
    eq(agentApiKeys.companyId, companyId), inArray(agentApiKeys.agentId, ids),
    isNull(agentApiKeys.revokedAt),
  ));
  for (const { id, status } of retired) {
    await recordAgentStatusEvent(tx as unknown as Db, companyId, id, status, "terminated");
  }
}

export async function releaseExpiredDoubles(ctx: CoordinationContext) {
  if (!ctx.readOnly && canManageBindings(ctx.member) && isPuqiWorkspace(ctx.deployment)) {
    await retireDoubles(ctx);
  }
}

async function lockAgent(ctx: CoordinationContext, id: string, grant?: Binding) {
  const dedicated = grant?.id === id;
  if (dedicated && (!isPuqiWorkspace(ctx.deployment) || grant.role !== "primary" || grant.issueId !== null
    || (grant.userId !== ctx.userId && !canManageBindings(ctx.member)))) throw invisible();
  const withinCompany = eq(agents.companyId, ctx.companyId);
  const [agent] = await ctx.tx.select({
    ...agentFields, ...(dedicated ? { instructions: agents.capabilities } : {}),
  }).from(agents).where(and(
    withinCompany, eq(agents.id, id),
    dedicated ? and(eq(agents.adapterType, "headless"), eq(agents.status, "idle"),
      sql`${agents.metadata} -> 'puqiDouble' = 'true'::jsonb`) : ordinaryAgent(),
  )).for("share");
  if (!agent || agent.lifecycleState !== "ready" || !["active", "idle", "running"].includes(agent.status)) {
    throw invisible();
  }
  const chain = await readAgentReportingChain(ctx.tx, agent);
  // Re-read under lock. A reporting-line change during discovery that leads
  // outside the locked chain fails the native eligibility check.
  const managers = chain.length ? await ctx.tx.select(agentFields).from(agents)
    .where(and(withinCompany, ordinaryAgent(), inArray(agents.id, chain.map((row) => row.id))))
    .orderBy(asc(agents.id)).for("share") : [];
  if (!getAgentWorkEligibility({ agent, agents: managers }).invokable) throw invisible();
  if (dedicated) {
    const profile = coordinationBindingSchema.shape.double.safeParse({ name: agent.name, instructions: agent.instructions });
    if (!profile.success) throw invisible();
    return profile.data;
  }
}

function byId(ctx: CoordinationContext, id: string) {
  return and(eq(bindings.companyId, ctx.companyId), eq(bindings.id, id));
}

// Callers lock the relevant Issue/card first and independently enforce its
// permissions. This lookup proves only the single named delegation.
export async function requireBinding(
  ctx: CoordinationContext, bindingId: string, member: Member, issueId: string | null,
  roles: readonly string[], agentId: string | null = null,
): Promise<Binding> {
  const current = await ctx.memberFor(member.userId);
  if (current.generation !== member.generation) throw invisible();
  const [row] = await ctx.tx.select().from(bindings)
    .where(and(byId(ctx, bindingId), eq(bindings.userId, member.userId))).for("share");
  if (!row) throw invisible();
  checkBinding(row, { companyId: ctx.companyId, member: current, issueId, roles, agentId }, await ctx.now());
  if (row.agentId) await lockAgent(ctx, row.agentId, row);
  ctx.validUntil(row.expiresAt, row.userId === ctx.userId);
  return row;
}

type Bind = Extract<CoordinationCommand, { action: "bind" }>;

async function createDouble(ctx: CoordinationContext, position: string, profile: NonNullable<Bind["double"]>) {
  const { companyId, tx } = ctx;
  const [company] = await tx.select({ approval: companies.requireBoardApprovalForNewAgents })
    .from(companies).where(and(eq(companies.id, companyId), eq(companies.status, "active"))).for("share");
  if (!company) throw invisible();
  if (company.approval) throw conflict("该公司创建智能体需要先审批，无法直接创建岗位替身");
  await retireDoubles(ctx);

  // Headless creation records the native lifecycle event, disables timer and
  // on-demand wakes, and issues no API key or standard hire permission grants.
  const { createHeadlessAgentInTransaction } = await import("../agent-lifecycle.js");
  const created = await createHeadlessAgentInTransaction(tx as unknown as Db, {
    companyId, name: profile.name, role: "general", createdByUserId: ctx.userId,
  });
  const [agent] = await tx.update(agents).set({
    status: "idle", title: position, capabilities: profile.instructions,
    permissions: { canCreateAgents: false, canCreateSkills: false }, metadata: { puqiDouble: true },
  }).where(and(
    eq(agents.companyId, companyId), eq(agents.id, created.id), eq(agents.lifecycleState, "ready"),
    eq(agents.adapterType, "headless"), eq(agents.status, "active"),
  )).returning({ id: agents.id });
  if (!agent) throw invisible();
  return agent.id;
}

async function bind(ctx: CoordinationContext, input: Bind, replay?: CommandResult) {
  const { companyId, tx } = ctx;
  const { userId, position, role, agentId, issueId, double } = input;
  if (double && (!isPuqiWorkspace(ctx.deployment) || role !== "primary" || issueId !== null ||
      agentId !== null || input.expectedVersion !== 0)) throw invisible();
  const member = await ctx.memberFor(userId);
  if (member.role === "viewer") throw invisible();
  if (issueId) {
    await ctx.issue(issueId, true);
    await ctx.issue(issueId, false, member);
  }
  if (replay) {
    const row = await requireBinding(ctx, replay.targetId, member, issueId, [role], double ? replay.targetId : agentId);
    if (row.issueId !== issueId || row.position !== position || row.grantedByUserId !== ctx.userId) throw invisible();
    return replay;
  }
  if (agentId) await lockAgent(ctx, agentId);
  // Different request keys can race for the same grant, including unscoped
  // human grants. Serialize that identity only; expiry permits a fresh grant.
  const key = JSON.stringify(["coordination.bind", companyId, userId, position, role, agentId, issueId]);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  const now = await ctx.now();
  const expiresAt = new Date(input.expiresAt);
  if (!(expiresAt > now)) throw unprocessable("岗位授权到期时间必须晚于当前时间");
  ctx.validUntil(expiresAt, false);
  const [duplicate] = await tx.select({ id: bindings.id }).from(bindings).where(and(
    eq(bindings.companyId, companyId), eq(bindings.userId, userId),
    eq(bindings.membershipGeneration, member.generation), eq(bindings.position, position), eq(bindings.role, role),
    double ? eq(bindings.agentId, bindings.id) : agentId ? eq(bindings.agentId, agentId) : isNull(bindings.agentId),
    issueId ? eq(bindings.issueId, issueId) : isNull(bindings.issueId),
    isNull(bindings.revokedAt), gt(bindings.expiresAt, now),
  )).limit(1);
  if (duplicate) throw conflict("已有相同的有效岗位授权，请先撤销原授权");
  const doubleId = double ? await createDouble(ctx, position, double) : undefined;
  const [result] = await tx.insert(bindings).values({
    companyId, userId, position, role, issueId, id: doubleId, agentId: doubleId ?? agentId, expiresAt,
    membershipGeneration: member.generation, grantedByUserId: ctx.userId,
  }).returning({ targetId: bindings.id, version: bindings.version });
  if (!result) throw invisible();
  return result;
}

export async function bindingsCommand(
  ctx: CoordinationContext, command: CoordinationCommand, replay?: CommandResult,
): Promise<CommandResult | null> {
  if (command.action !== "bind" && command.action !== "revokeBinding") return null;
  if (!canManageBindings(ctx.member)) throw invisible();
  if (command.action === "bind") return bind(ctx, command, replay);

  const filter = byId(ctx, command.bindingId);
  const [scope] = await ctx.tx.select({ issueId: bindings.issueId }).from(bindings).where(filter);
  if (!scope) throw invisible();
  if (scope.issueId) await ctx.issue(scope.issueId, true);
  // Revocation must still be possible after the grantee leaves or the Agent stops.
  const [row] = await ctx.tx.select().from(bindings).where(filter).for("update");
  if (!row || row.issueId !== scope.issueId) throw invisible();
  if (replay) {
    if (replay.targetId !== row.id || !row.revokedAt) throw invisible();
    if (row.id === row.agentId) await retireDoubles(ctx, row.id);
    return replay;
  }
  assertVersion(row.version, command.expectedVersion);
  if (row.revokedAt) throw conflict("该岗位授权已撤销");
  const now = await ctx.now();
  const [result] = await ctx.tx.update(bindings)
    .set({ revokedAt: now, updatedAt: now, version: row.version + 1 })
    .where(and(filter, eq(bindings.version, row.version), isNull(bindings.revokedAt)))
    .returning({ targetId: bindings.id, version: bindings.version });
  if (!result) throw conflict("岗位授权已变化，请刷新后重试");
  if (row.id === row.agentId) await retireDoubles(ctx, row.id);
  return result;
}

export async function bindingsBoard(ctx: CoordinationContext): Promise<CoordinationBoard["bindings"]> {
  const canRevoke = canManageBindings(ctx.member);
  const active = and(
    eq(bindings.companyId, ctx.companyId), isNull(bindings.revokedAt),
    gt(bindings.expiresAt, sql`clock_timestamp()`),
    canRevoke ? undefined : or(eq(bindings.userId, ctx.userId), isNull(bindings.agentId), ne(bindings.agentId, bindings.id)),
  );
  const rows = await ctx.tx.select().from(bindings).where(active).orderBy(asc(bindings.issueId), asc(bindings.id));
  type Probe = ReturnType<CoordinationContext["fork"]>;
  const visible = new Map<string, { row: Binding; checks: Set<Probe>; double?: CoordinationBinding["double"] }>();
  const checkedAgents = new Set<string>();
  const checkedIssues = new Map<string, Probe>();
  const now = await ctx.now();
  for (const row of rows) {
    if (row.id === row.agentId && row.userId !== ctx.userId && !canRevoke) continue;
    const checks = new Set<Probe>();
    let double: CoordinationBinding["double"];
    try {
      const member = await ctx.memberFor(row.userId);
      checkCurrentBinding(row, ctx.companyId, member, now);
      if (row.id === row.agentId) {
        // Revocation locks the grant before terminating the agent. Take the
        // same locks in the same order, only for the viewer's visible grants.
        if (!isPuqiWorkspace(ctx.deployment)) continue;
        const [live] = await ctx.tx.select({ id: bindings.id }).from(bindings)
          .where(and(active, eq(bindings.id, row.id), eq(bindings.version, row.version))).for("share");
        if (!live) continue;
      }
      if (row.issueId) {
        for (const user of [ctx.member, member]) {
          const key = JSON.stringify([row.issueId, user.userId]);
          let probe = checkedIssues.get(key);
          if (!probe) {
            probe = ctx.fork();
            await probe.issue(row.issueId, false, user);
            checkedIssues.set(key, probe);
          }
          checks.add(probe);
        }
      }
      if (row.agentId && !checkedAgents.has(row.agentId)) {
        double = await lockAgent(ctx, row.agentId, row);
        // Only an ordinary Agent can satisfy multiple grants.
        if (!double) checkedAgents.add(row.agentId);
      }
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) continue;
      throw error;
    }
    visible.set(row.id, { row, checks, double });
  }
  if (!visible.size) return [];
  // Lock only visible bindings, after checking the relevant Issue ACLs.
  // Reject a concurrent revoke or replacement between discovery and display.
  const locked = await ctx.tx.select({ id: bindings.id, version: bindings.version }).from(bindings)
    .where(and(active, inArray(bindings.id, [...visible.keys()]))).orderBy(asc(bindings.issueId), asc(bindings.id))
    .for("share");
  const result: CoordinationBoard["bindings"] = [];
  const displayTime = await ctx.now();
  for (const current of locked) {
    const candidate = visible.get(current.id);
    if (!candidate) continue;
    const { row, checks, double } = candidate;
    if (row.version !== current.version || row.expiresAt <= displayTime) continue;
    // A cached ACL may first have been probed for a now-hidden binding.
    // Merge it only when at least one of its rows survives the shared lock.
    for (const probe of checks) probe.accept();
    if (row.userId === ctx.userId || double) ctx.validUntil(row.expiresAt, row.userId === ctx.userId);
    result.push({
      id: row.id, version: row.version, userId: row.userId, role: row.role, position: row.position,
      agentId: row.agentId, issueId: row.issueId, grantedByUserId: row.grantedByUserId,
      createdAt: row.createdAt.toISOString(), expiresAt: row.expiresAt.toISOString(),
      revokedAt: null, canRevoke, ...(double ? { double } : {}),
    });
  }
  return result;
}
