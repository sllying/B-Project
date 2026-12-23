import { createHash } from "node:crypto";
import type { coordinationCards, coordinationDeliveries, coordinationProposals } from "@paperclipai/db";
import {
  COORDINATION_PROPOSAL_MAX_AGE_MS, type CoordinationDelivery, type CoordinationImpact, type CoordinationSpec,
} from "@paperclipai/shared";
import { conflict, unprocessable } from "../../errors.js";
import { assertVersion, invisible, type BoardIssue, type Member } from "./context.js";
import { requireSubstance, sameEvidence } from "./responsibility-rules.js";

export type PlanCard = typeof coordinationCards.$inferSelect;
export type Proposal = typeof coordinationProposals.$inferSelect;

// jsonb changes key order. Preserve array order (including the approved input
// manifest), but never depend on the ordering of object keys after a round trip.
export function planDigest(value: unknown) {
  const serialized = JSON.stringify(value, (_, v) => {
    if (!v || typeof v !== "object" || Array.isArray(v)) return v;
    return Object.fromEntries(Object.keys(v).sort().map((key) => [key, v[key]]));
  });
  return createHash("sha256").update(serialized).digest("hex");
}

export function sameGeneration(generations: Record<string, string>, member: Member) {
  return Object.hasOwn(generations, member.userId) && generations[member.userId] === member.generation;
}

// Static prefilter only. assertCardAccess also verifies the named binding.
// Other owners can manage a personal card but cannot act for its sole member.
export function canReadCard(card: Pick<PlanCard, "spec" | "generations" | "executorUserId">, member: Member) {
  const { spec, generations } = card;
  const enrolled = sameGeneration(generations, member);
  if (spec.executorUserId === spec.reviewerUserId) {
    return enrolled && member.role === "owner" && member.userId === spec.executorUserId &&
      card.executorUserId === member.userId && spec.ownerUserId === member.userId;
  }
  if (member.role === "owner") return enrolled || !Object.hasOwn(generations, member.userId);
  if (!enrolled) return false;
  return [spec.ownerUserId, spec.reviewerUserId, spec.executorUserId, card.executorUserId,
    ...spec.audienceUserIds].includes(member.userId) || Boolean(spec.backupBindingId);
}

export function canManageCard(card: Pick<PlanCard, "spec" | "generations">, member: Member) {
  if (member.role === "viewer") return false;
  if (member.role === "owner" && !Object.hasOwn(card.generations, member.userId)) return true;
  return sameGeneration(card.generations, member) &&
    (member.role === "owner" || card.spec.ownerUserId === member.userId);
}

// Only the approved handover amount and the current scope's visible delivery
// may affect the next submission. Never probe a previous audience's history.
export function cumulativeSpend(card: Pick<PlanCard, "spentBaselineCents" | "delivery">) {
  return Math.max(card.spentBaselineCents, card.delivery?.spentCents ?? 0);
}

export function checkSubmission(
  card: Pick<PlanCard, "spentBaselineCents" | "delivery" | "decision" | "spec">,
  delivery: CoordinationDelivery,
) {
  checkDelivery(card.spec, delivery);
  if (delivery.spentCents < cumulativeSpend(card)) throw conflict("累计申报用量不能低于本卡已确认的承接金额");
  if (card.delivery && card.decision?.decision === "return") checkResubmission(card.delivery, delivery);
  return delivery;
}

export function dependencySatisfied(
  card: Pick<PlanCard, "status" | "completedAt">, nativeStatus: string,
) {
  return nativeStatus === "done" && card.completedAt !== null &&
    (card.status === "completed" || card.status === "archived");
}

// After a scope change both current card access (checked by the caller) and
// access to that particular submission are required. Never relabel a later
// visible decision as the first one when the original is private.
export function projectHistory(
  events: (typeof coordinationDeliveries.$inferSelect)[], member: Member, original: PlanCard["firstDecision"],
) {
  const history = events.filter((event) => sameGeneration(event.generations, member) ||
    (member.role === "owner" && !Object.hasOwn(event.generations, member.userId) &&
      Object.keys(event.generations).length > 1)).map((event) => ({
    id: event.id, cardVersion: event.cardVersion, actorUserId: event.actorUserId,
    createdAt: event.createdAt.toISOString(), delivery: event.delivery, decision: event.decision,
  }));
  // RLS may already have removed the earliest decisions before this query.
  const first = history.find((event) => event.decision)?.decision;
  const firstDecision = first && original && planDigest(first) === planDigest(original) ? first : null;
  return { history, firstDecision };
}

export function canPropose(
  member: Member,
  issue: Pick<BoardIssue, "responsibleUserId" | "assigneeUserId" | "createdByUserId">,
  card?: Pick<PlanCard, "spec" | "generations">,
) {
  if (card) return canManageCard(card, member);
  if (member.role === "owner") return true;
  if (member.role === "viewer") return false;
  return (issue.responsibleUserId ?? issue.assigneeUserId ?? issue.createdByUserId) === member.userId;
}

export function canSign(member: Member, row: Pick<Proposal, "approverUserId" | "generations">) {
  return member.role === "owner" && row.approverUserId === member.userId && sameGeneration(row.generations, member);
}

export function checkProposalWindow(createdAt: Date, expiresAt: Date, now: Date) {
  const duration = expiresAt.getTime() - createdAt.getTime();
  if (!Number.isFinite(duration) || createdAt > now || duration <= 0 || duration > COORDINATION_PROPOSAL_MAX_AGE_MS) {
    throw unprocessable("授权期限须在提议发出后 7 天内");
  }
  if (expiresAt <= now) throw conflict("授权已过期，请重新发起");
}

// Only an explicitly acknowledged archive may carry an unresolved conflict.
// Neither the proposal nor its approval reads or adjudicates the reply.
export function checkPlanConflict(
  subject: Pick<Proposal, "kind" | "reason">, proposer: Member, pending: boolean, acknowledged: boolean,
) {
  if (pending && subject.kind !== "delete") throw conflict("仍有待核的迟到答复，请先完成复核");
  if (pending !== acknowledged) throw conflict("待核冲突与确认内容不一致，请刷新核对后重新申请归档");
  if (pending) {
    if (proposer.role !== "owner") throw invisible();
    requireSubstance(subject.reason);
  }
}

// A stale scope can still occupy the unique slot. Only the DB's cleanup
// predicate knows whether a replacement will atomically retire it.
export function proposalState(
  row: Pick<Proposal, "status" | "expiresAt">, now: Date,
  access: { current: boolean; signerCanWrite: boolean; blocksResubmission: boolean },
) {
  let status = row.status;
  const pending = status === "pending";
  if (pending && row.expiresAt <= now) status = "expired";
  else if (pending && (!access.current || !access.blocksResubmission)) status = "superseded";
  return {
    status, canDecide: status === "pending" && access.signerCanWrite,
    canReturn: pending && row.expiresAt > now && access.signerCanWrite,
    blocksResubmission: pending && row.expiresAt > now && access.blocksResubmission,
  };
}

export function checkSignature(
  member: Member, row: Pick<Proposal, "status" | "approverUserId" | "generations" | "version" | "expiresAt" | "digest">,
  input: { expectedVersion: number; digest: string }, now: Date,
) {
  if (!canSign(member, row)) throw invisible();
  assertVersion(row.version, input.expectedVersion);
  if (row.status !== "pending" || input.digest !== row.digest || row.expiresAt <= now) {
    throw conflict("申请已处理、已过期或摘要不符，请刷新");
  }
}

export function checkChange(
  subject: Pick<Proposal, "kind" | "expectedVersion" | "goalId" | "spec">,
  card?: Pick<PlanCard, "version" | "goalId" | "status">,
) {
  const { kind, spec, goalId, expectedVersion } = subject;
  assertVersion(card?.version ?? 0, expectedVersion);
  if ((kind === "create") !== !card || (kind === "create" || kind === "modify") !== Boolean(spec)) {
    throw conflict("请核对本卡与授权动作");
  }
  if (card && (card.goalId !== goalId || card.status === "archived" ||
    (card.status === "completed" && kind !== "delete"))) {
    throw conflict("目标或卡片状态不允许本次操作");
  }
}

export function checkScope(spec: CoordinationSpec, now: Date, previous?: Pick<PlanCard, "spec" | "delivery" | "spentBaselineCents">) {
  if (Date.parse(spec.nextCheckinAt) <= now.getTime() || Date.parse(spec.finalDeadlineAt) <= now.getTime()) {
    throw conflict("检查点或交期已过，请更新方案");
  }
  if (previous && planDigest(previous.spec) === planDigest(spec)) throw conflict("修改方案与原方案相同");
  if (previous && spec.budgetCents < cumulativeSpend(previous)) {
    throw conflict("预算不能低于已申报用量");
  }
  const old = new Map(previous?.spec.inputs.map((row) => [row.lineId, row]));
  for (const row of spec.inputs) {
    const before = old.get(row.lineId);
    if (before && (before.version > row.version ||
      (before.version === row.version && planDigest(before.evidence) !== planDigest(row.evidence)))) {
      throw conflict("输入依据已变更，请更新对应行版本");
    }
  }
}

export function checkInputVersions(spec: CoordinationSpec, versions: Map<string, number> | null) {
  if (versions && spec.inputs.some((input) => versions.get(input.lineId) !== input.version)) {
    throw conflict("询价行已变化，请重新核对行号、版本和证据并申请修改");
  }
}

export function checkDelivery(spec: CoordinationSpec, delivery: CoordinationDelivery) {
  if (delivery.evidence.length === 0) throw unprocessable("交付缺少证据");
  if (delivery.spentCents > spec.budgetCents) throw conflict("申报用量超出本卡预算，请先申请修改");
  requireSubstance(delivery.result);
  const versions = new Map<string, Set<string>>();
  for (const evidence of delivery.evidence) {
    requireSubstance(evidence.source, evidence.version);
    const seen = versions.get(evidence.source) ?? new Set<string>();
    if (seen.has(evidence.version)) throw unprocessable("交付证据重复");
    seen.add(evidence.version);
    versions.set(evidence.source, seen);
  }
  return delivery;
}

export function checkResubmission(previous: CoordinationDelivery, delivery: CoordinationDelivery) {
  if (delivery.spentCents < previous.spentCents) throw conflict("累计申报用量不能减少");
  if (delivery.result === previous.result && delivery.evidence.every((ref) =>
    previous.evidence.some((before) => sameEvidence(ref, before)))) {
    throw conflict("请更新退回的成果或补充证据后重新提交");
  }
}

export function checkAcceptance(card: Pick<PlanCard, "status" | "delivery" | "decision" | "spec" | "wait" | "pausedFrom">) {
  if (card.status !== "accepted" || !card.delivery || card.wait || card.pausedFrom ||
      card.decision?.decision !== "accept" || card.decision.reviewerUserId !== card.spec.reviewerUserId) {
    throw conflict("请先由指定验收人核对并签收本次交付");
  }
  checkDelivery(card.spec, card.delivery);
}

export function checkCompletion(
  status: string, impact: Pick<CoordinationImpact, "blockers" | "inFlight" | "quoteVersion" | "quoteFinalized">,
  openDependencies: boolean,
) {
  if (status === "blocked" || status === "cancelled" || impact.blockers.length || impact.inFlight || openDependencies) {
    throw conflict("仍有依赖、阻断或在途事项，请先处理");
  }
  if (impact.quoteVersion !== null && impact.quoteFinalized !== true) {
    throw conflict("请先在询价中完成全部明细签收并关单");
  }
}
