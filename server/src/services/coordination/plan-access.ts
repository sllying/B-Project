import { and, eq, sql } from "drizzle-orm";
import { coordinationBindings, coordinationCards as cards } from "@paperclipai/db";
import { coordinationReviewAllowed, type CoordinationSpec } from "@paperclipai/shared";
import { HttpError, unprocessable } from "../../errors.js";
import { requireBinding } from "./bindings.js";
import { invisible, type CoordinationContext, type Member } from "./context.js";
import { canManageCard, canReadCard, type PlanCard } from "./plan-rules.js";

export { canReadCard } from "./plan-rules.js";

export function byIssue(ctx: CoordinationContext, issueId: string) {
  return and(eq(cards.companyId, ctx.companyId), eq(cards.issueId, issueId));
}

// RLS can hide a linked card even after the native Issue passed its ACL.
// Only an explicit false from the scoped guard proves the Issue is unbound.
export async function assertUnbound(ctx: CoordinationContext, issueId: string) {
  const [row] = await ctx.tx.execute<{ linked: boolean | null }>(
    sql`select coordination.has_card(${ctx.companyId}::uuid, ${issueId}::uuid) as linked`,
  );
  if (row?.linked !== false) throw invisible();
}

// Call only for a currently visible, pending proposal of the actor. A NULL
// result means the actor lost access, never that the slot is available.
export async function proposalBlocks(ctx: CoordinationContext, proposalId: string) {
  const [row] = await ctx.tx.execute<{ occupied: boolean | null }>(
    sql`select coordination.proposal_blocks(${ctx.companyId}::uuid, ${proposalId}::uuid) as occupied`,
  );
  if (typeof row?.occupied !== "boolean") throw invisible();
  return row.occupied;
}

export async function assertCardAccess(ctx: CoordinationContext, card: PlanCard, member: Member) {
  if (card.companyId !== ctx.companyId || !canReadCard(card, member)) throw invisible();
  const { spec, issueId } = card;
  if (member.userId === spec.executorUserId) {
    if (spec.bindingId) await requireBinding(ctx, spec.bindingId, member, issueId, ["primary", "use"], spec.agentId);
    return;
  }
  const direct = [spec.ownerUserId, spec.reviewerUserId, ...spec.audienceUserIds].includes(member.userId);
  if (member.userId === card.executorUserId || (!direct && member.role !== "owner")) {
    if (!spec.backupBindingId) throw invisible();
    await requireBinding(ctx, spec.backupBindingId, member, issueId, ["backup"], spec.agentId);
  }
}

// Only for the plan's management path, after Issue and P1 checks. Never use
// this fallback for execution, acceptance, handoffs or private conversations.
export function assertManagement(ctx: CoordinationContext, card: PlanCard, member: Member) {
  if (card.companyId !== ctx.companyId || !canManageCard(card, member)) throw invisible();
}

export async function managementOnly(ctx: CoordinationContext, card: PlanCard) {
  const check = ctx.fork();
  const entitled = await visible(async () => {
    await assertCardAccess(check, card, ctx.member);
    return true;
  });
  if (entitled) {
    check.accept();
    return false;
  }
  assertManagement(ctx, card, ctx.member);
  return true;
}

// Callers using this lower-level lock must establish issue and business access
// themselves, e.g. a responder with access to one request but not the full card.
export async function lockCard(ctx: CoordinationContext, issueId: string): Promise<PlanCard | undefined> {
  const [card] = await ctx.tx.select().from(cards).where(byIssue(ctx, issueId)).for("update");
  return card;
}

export async function loadCard(
  ctx: CoordinationContext, issueId: string, write = false, member: Member = ctx.member,
): Promise<PlanCard> {
  const current = await ctx.memberFor(member.userId);
  if (member.generation !== current.generation) throw invisible();
  await ctx.issue(issueId, write, current);
  const card = write ? await lockCard(ctx, issueId) :
    (await ctx.tx.select().from(cards).where(byIssue(ctx, issueId)).for("share"))[0];
  if (!card) throw invisible();
  await assertCardAccess(ctx, card, current);
  return card;
}

export async function scopeGenerations(
  ctx: CoordinationContext, issueId: string, spec: CoordinationSpec, approver: Member,
) {
  const writers = new Set([spec.ownerUserId, spec.executorUserId, spec.reviewerUserId]);
  const primary = spec.bindingId ? await requireBinding(ctx, spec.bindingId,
    await ctx.memberFor(spec.executorUserId), issueId, ["primary", "use"], spec.agentId) : null;
  if (spec.agentId && !primary) throw invisible();
  let backupUserId: string | null = null;
  if (spec.backupBindingId) {
    const [target] = await ctx.tx.select({ userId: coordinationBindings.userId }).from(coordinationBindings)
      .where(and(eq(coordinationBindings.companyId, ctx.companyId), eq(coordinationBindings.id, spec.backupBindingId)));
    if (!target) throw invisible();
    const backup = await requireBinding(ctx, spec.backupBindingId, await ctx.memberFor(target.userId),
      issueId, ["backup"], spec.agentId);
    if (backup.userId === spec.executorUserId || (primary && primary.position !== backup.position)) {
      throw unprocessable("备岗须为同岗位的另一名成员");
    }
    backupUserId = backup.userId;
    writers.add(backupUserId);
  }
  if (approver.role !== "owner" || !coordinationReviewAllowed(spec, approver.userId, backupUserId)) {
    throw unprocessable("团队卡的执行人和备岗不能验收本卡。本人复核仅限公司所有者亲自批准的个人卡");
  }
  const members = new Map<string, string>();
  for (const id of new Set([...writers, ...spec.audienceUserIds])) {
    const participant = await ctx.memberFor(id);
    await ctx.issue(issueId, writers.has(id), participant);
    members.set(id, participant.generation);
  }
  return Object.fromEntries(members);
}

export async function visible<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return undefined;
    throw error;
  }
}
