import { isDeepStrictEqual } from "node:util";
import { and, asc, desc, eq, gt, lte, sql } from "drizzle-orm";
import {
  authSessions, companyDecisionModels, coordinationBindings, executionRates as rates,
  executionSubscriptions, goals, quoteGrants, quotes, type Db,
} from "@paperclipai/db";
import type { ExecutionBlockReason } from "@paperclipai/shared";
import { conflict } from "../../errors.js";
import { invisible, type CoordinationContext, type Member } from "../coordination/context.js";
import { assertCardAccess } from "../coordination/plan-access.js";
import { checkInputs } from "../coordination/plan-delivery.js";
import { planDigest, sameGeneration } from "../coordination/plan-rules.js";
import { assertNoPendingConflict } from "../coordination/responsibility-read.js";
import { decisionModelService } from "../decision-models.js";
import { checkIssue } from "../quote-access.js";
import type { executionAccess } from "./access.js";
import { changed, executionPacket, previewDeadline, semanticKey, signedPreview, type Effect } from "./action-policy.js";
import { resolveExecutionBudgetScopes } from "./budget.js";
import { executionEnabled, type ExecutionDecisionRoute } from "./decision.js";
import { quoteExecutionRate } from "./pricing.js";

export type Access = Awaited<ReturnType<typeof executionAccess>>;
type Phase = "preview" | "command" | "admit" | "held";

// A signed revision is bound to the exact Better Auth session, not just
// a username. Never store that session id in an effect or read a token.
async function signedMember(
  ctx: CoordinationContext, access: Access, member: Member, revision: string, write: boolean,
) {
  if (member.role === "viewer") throw invisible();
  if (member.userId === ctx.userId) {
    if (revision !== ctx.viewerRevision) throw changed();
    return;
  }
  const issue = await ctx.issue(access.issue.id, write, member);
  if (!write) await checkIssue(ctx.tx, issue, member, true);
  await assertCardAccess(ctx, access.card, member);
  // Match P2 viewerRevision and metering.valid_signer inside PostgreSQL.
  // Lock just this signature, never return another person's session ids.
  const prefix = JSON.stringify(["coordination", ctx.companyId, member.userId]).slice(0, -1) + ",";
  const suffix = "," + JSON.stringify(member.generation) + "]";
  const [session] = await ctx.tx.select({ expiresAt: authSessions.expiresAt }).from(authSessions).where(and(
    eq(authSessions.userId, member.userId), sql`${authSessions.expiresAt} > clock_timestamp()`,
    sql`encode(sha256(convert_to(${prefix}::text || to_json(${authSessions.id})::text ||
      ${suffix}::text, 'UTF8')), 'hex') = ${revision}`,
  )).limit(1).for("share");
  if (!session) throw changed();
  ctx.validUntil(session.expiresAt);
}

export async function assertTaskCurrent(ctx: CoordinationContext, access: Access) {
  const { issue, card } = access;
  if (card.issueId !== issue.id || card.companyId !== ctx.companyId || issue.companyId !== ctx.companyId ||
      (issue.goalId && issue.goalId !== card.goalId)) throw changed();
  await checkInputs(ctx, issue.id, card.spec);
  await assertNoPendingConflict(ctx, issue.id);
  const [goal] = await ctx.tx.select({ status: goals.status, updatedAt: goals.updatedAt }).from(goals)
    .where(and(eq(goals.companyId, ctx.companyId), eq(goals.id, card.goalId))).for("share");
  if (!goal || !["active", "planned"].includes(goal.status)) throw changed();
  return goal;
}

async function taskBasis(ctx: CoordinationContext, access: Access, effect: Effect | undefined, write: boolean) {
  const { companyId, tx } = ctx;
  const { card, issue } = access;
  const executor = await ctx.memberFor(card.executorUserId);
  const actorRevision = effect?.actorRevision ?? ctx.viewerRevision;
  if (!sameGeneration(card.generations, executor) || (effect && (
    effect.userId !== executor.userId || effect.generation !== executor.generation ||
    effect.companyId !== companyId || effect.issueId !== issue.id || effect.cardVersion !== card.version
  ))) throw changed();
  await signedMember(ctx, access, executor, actorRevision, write);
  if (effect && effect.status !== "requested") {
    if (!effect.approverUserId || !effect.approverRevision || !effect.approvalReceiptId || !effect.approvedAt) throw changed();
    const payer = await ctx.memberFor(effect.approverUserId);
    if (payer.role !== "owner" || payer.generation !== effect.approverGeneration) throw changed();
    await signedMember(ctx, access, payer, effect.approverRevision, write);
  }
  const goal = await assertTaskCurrent(ctx, access);
  // P1 and P2 serialize grant changes on the locked Issue. Only opaque
  // revision metadata participates in the digest. Nothing here is model input.
  const [quote] = await tx.select({
    id: quotes.id, version: quotes.version, grantUpdatedAt: quoteGrants.updatedAt,
    grantExpiry: quoteGrants.expiresAt,
  }).from(quotes).leftJoin(quoteGrants, and(
    eq(quoteGrants.companyId, quotes.companyId), eq(quoteGrants.quoteId, quotes.id),
    eq(quoteGrants.userId, executor.userId),
  )).where(and(eq(quotes.companyId, companyId), eq(quotes.issueId, issue.id)));
  const bindingId = card.executorUserId === card.spec.executorUserId ? card.spec.bindingId : card.spec.backupBindingId;
  const [binding] = bindingId ? await tx.select({
    version: coordinationBindings.version, expiresAt: coordinationBindings.expiresAt,
  }).from(coordinationBindings).where(and(
    eq(coordinationBindings.companyId, companyId), eq(coordinationBindings.id, bindingId),
    eq(coordinationBindings.userId, card.executorUserId),
  )) : [];
  if (bindingId && !binding) throw changed();
  const taskRevision = planDigest({
    cardId: card.id, version: card.version, updatedAt: card.updatedAt, goalId: card.goalId, goal,
    spec: card.spec, generations: card.generations, binding, quote, issue,
  });
  const limits: Date[] = [];
  if (binding) limits.push(binding.expiresAt);
  if (quote?.grantExpiry && executor.role !== "owner") limits.push(quote.grantExpiry);
  return {
    limits, basis: {
      effectKey: semanticKey(companyId, issue.id, card.version), userId: executor.userId,
      generation: executor.generation, actorRevision, taskRevision,
    },
  };
}

async function currentRate(ctx: CoordinationContext, now: Date) {
  const [rate] = await ctx.tx.select().from(rates).where(and(
    eq(rates.companyId, ctx.companyId), lte(rates.validFrom, now),
  )).orderBy(desc(rates.version)).limit(1);
  return rate;
}

async function subscriptionMissing(ctx: CoordinationContext, now: Date) {
  const [subscription] = await ctx.tx.select({
    enabled: executionSubscriptions.enabled, expiresAt: executionSubscriptions.expiresAt,
  }).from(executionSubscriptions).where(and(eq(executionSubscriptions.companyId, ctx.companyId),
    lte(executionSubscriptions.validFrom, now))).orderBy(desc(executionSubscriptions.version)).limit(1);
  return !subscription?.enabled || subscription.expiresAt <= now;
}

// Disabled deployments can show real configuration gaps without resolving
// connections or touching private wallet balances. Never choose an older rate.
async function disabledReasons(ctx: CoordinationContext, now: Date): Promise<ExecutionBlockReason[]> {
  const blockers: ExecutionBlockReason[] = ["disabled"];
  if (await subscriptionMissing(ctx, now)) blockers.push("subscription");
  const [connection] = await ctx.tx.select({ enabled: companyDecisionModels.enabled })
    .from(companyDecisionModels).where(eq(companyDecisionModels.companyId, ctx.companyId));
  if (!connection?.enabled) blockers.push("connection");
  const rate = await currentRate(ctx, now);
  if (!rate?.enabled || rate.expiresAt <= now) blockers.push("rate");
  return blockers;
}

function blocked(...blockers: ExecutionBlockReason[]) {
  return { blockers, offer: null };
}

// Rebuild, never replay, the model packet and commercial terms. The held
// phase validates attribution without attempting to reserve the same funds
// again, which must work even when this invocation consumed all headroom.
export async function executionOffer(
  ctx: CoordinationContext, access: Access, phase: Phase, effect?: Effect,
  requestedExpiry?: string, admittedRoute?: ExecutionDecisionRoute,
) {
  const { companyId, tx } = ctx;
  if (!executionEnabled()) return blocked(...await disabledReasons(ctx, await ctx.now()));
  const { card, issue } = access;
  const { basis, limits } = await taskBasis(ctx, access, effect, phase !== "preview");
  const decisions = decisionModelService(tx as unknown as Db);
  const route = admittedRoute ?? await decisions.executionRoute({
    companyId, userId: basis.userId, issueId: issue.id,
  });
  const now = await ctx.now();
  const rate = await currentRate(ctx, now);
  if (!route || !rate?.enabled || rate.expiresAt <= now) {
    const reasons: ExecutionBlockReason[] = [];
    if (await subscriptionMissing(ctx, now)) reasons.push("subscription");
    if (!route) reasons.push("connection");
    if (!rate?.enabled || rate.expiresAt <= now) reasons.push("rate");
    return blocked(...reasons);
  }
  if (route.connectionId !== rate.connectionId || route.grantId !== rate.grantId ||
      route.model !== rate.model || route.provider !== rate.provider) return blocked("route");
  const price = quoteExecutionRate(rate, { ...route, companyId }, now);
  if (!price) return blocked("rate");
  if ((phase === "preview" || phase === "command") &&
      !await decisions.executionBudgetAvailable(companyId, issue.projectId, price.maxCostCents)) {
    return blocked("native_budget");
  }
  // The capacity guard also rejects an outstanding hold on another version
  // of this issue. Old private effects are intentionally invisible to SELECT.
  const budget = await resolveExecutionBudgetScopes(
    tx, companyId, issue.id, basis.userId, price.maxUnits, price.maxCostCents,
    phase === "held" ? "held" : undefined,
  );
  if (budget.blockers.length) return blocked(...budget.blockers);
  const { subscriptionId, subscriptionVersion, subscriptionExpiresAt, budgetScopes,
    initiatorDepartmentId, executorDepartmentId, costDepartmentId } = budget;
  if (!subscriptionId || !subscriptionVersion || !subscriptionExpiresAt) return blocked("subscription");
  if (!initiatorDepartmentId || !executorDepartmentId || !costDepartmentId) return blocked("budget");
  const [replacement] = await tx.select({ at: rates.validFrom }).from(rates).where(and(
    eq(rates.companyId, companyId), gt(rates.version, rate.version),
  )).orderBy(asc(rates.validFrom)).limit(1);
  if (replacement) limits.push(replacement.at);
  const clock = await ctx.now();
  const packet = executionPacket(card, issue, clock);
  if (!effect && ctx.accessExpiresAt) limits.push(new Date(ctx.accessExpiresAt));
  limits.push(rate.expiresAt, subscriptionExpiresAt, packet.validUntil);
  const expiresAt = previewDeadline(clock, limits, effect?.preview.expiresAt ?? requestedExpiry);
  const allocation = { subscriptionId, rateId: rate.id, budgetScopes,
    initiatorDepartmentId, executorDepartmentId, costDepartmentId };
  const commercialRevision = planDigest({
    ...allocation, subscriptionVersion, pricing: rate.pricing,
    operationId: rate.operationId, maxCostCents: price.maxCostCents,
  });
  const preview = signedPreview({
    input: packet.input, purpose: "card_risk", recipient: rate.recipient, processingLocation: rate.processingLocation,
    provider: route.provider, model: route.model, rateVersion: rate.version, expiresAt: expiresAt.toISOString(),
    estimatedUnits: price.estimatedUnits.toString(), maxUnits: price.maxUnits.toString(),
    reconciliationSeconds: rate.reconciliationSeconds,
  }, { ...basis, commercialRevision, routeRevision: route.revision });
  if (effect && (effect.effectKey !== basis.effectKey || effect.expiresAt.getTime() !== expiresAt.getTime() ||
      !isDeepStrictEqual(effect.preview, preview) || effect.maxUnits !== price.maxUnits ||
      effect.estimatedUnits !== price.estimatedUnits || effect.maxCostCents !== price.maxCostCents ||
      effect.subscriptionId !== subscriptionId || effect.rateId !== rate.id ||
      effect.initiatorDepartmentId !== initiatorDepartmentId || effect.executorDepartmentId !== executorDepartmentId ||
      effect.costDepartmentId !== costDepartmentId || !isDeepStrictEqual(effect.budgetScopes, budgetScopes))) {
    throw changed();
  }
  if (phase !== "preview") ctx.validUntil(expiresAt);
  const terms = { ...price, ...allocation, expiresAt, preview, effectKey: basis.effectKey };
  return { blockers: [], offer: { route, terms } };
}

export function requireOffer(check: Awaited<ReturnType<typeof executionOffer>>, digest: string) {
  if (!check.offer) throw conflict("当前无法申请付费建议，请刷新核对或使用人工交接");
  if (check.offer.terms.preview.digest !== digest) throw changed();
  return check.offer;
}
