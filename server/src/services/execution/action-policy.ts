import { isDeepStrictEqual } from "node:util";
import type { executionEffects } from "@paperclipai/db";
import {
  executionInputSchema, executionPreviewSchema, type ExecutionBlockReason, type ExecutionCard,
  type ExecutionInput, type ExecutionPreview,
} from "@paperclipai/shared";
import { conflict, HttpError } from "../../errors.js";
import type { BoardIssue } from "../coordination/context.js";
import { planDigest, type PlanCard } from "../coordination/plan-rules.js";
import { checkOpenIssue } from "../coordination/responsibility-rules.js";
import { postgresErrorCode } from "../transient-lock-contention.js";

export type Effect = typeof executionEffects.$inferSelect;
export type Roles = { isOwner: boolean; isExecutor: boolean; isReviewer: boolean };

const day = 86_400_000;
const maxApprovalWindow = 15 * 60_000;

export function changed() {
  return new HttpError(412, "任务、授权或费用依据已变化，请刷新后重新核对");
}

export function expectedRejection(error: unknown): error is HttpError {
  // A wrapped storage or lock error cannot establish a business refusal.
  return error instanceof HttpError && [401, 403, 404, 409, 412, 422].includes(error.status) && !postgresErrorCode(error);
}

function deadline(iso: string, now: number): { band: ExecutionInput["nextCheckin"]; until: number } {
  const end = Date.parse(iso);
  if (!Number.isFinite(end)) throw conflict("请核对卡片期限");
  if (end <= now) return { band: "overdue", until: Infinity };
  if (end <= now + day) return { band: "within_day", until: end };
  if (end <= now + 7 * day) return { band: "within_week", until: end - day };
  return { band: "later", until: end - 7 * day };
}

// The approved P2 card is the only content source. A waiting card has either
// one explicit dependency or one help request not yet resumed. Never count
// private requests, other issues, messages, quote decisions or attachments.
export function executionPacket(
  card: Pick<PlanCard, "status" | "spec" | "wait" | "followUps" | "completedAt" | "pausedFrom">,
  issue: Pick<BoardIssue, "status" | "checkoutRunId" | "executionRunId" | "claimTokenHash">,
  now: Date,
) {
  checkOpenIssue(issue);
  if (card.completedAt || card.pausedFrom || !["assigned", "active", "waiting", "submitted"].includes(card.status)) {
    throw conflict("当前任务不接受新建议");
  }
  const next = deadline(card.wait?.nextCheckinAt ?? card.spec.nextCheckinAt, now.getTime());
  const final = deadline(card.spec.finalDeadlineAt, now.getTime());
  if (final.band === "overdue") throw conflict("任务期限已过，请先核对任务");
  const input = executionInputSchema.parse({
    status: card.status,
    inputCount: card.spec.inputs.length,
    blockerCount: card.wait || issue.status === "blocked" ? 1 : 0,
    pendingHelpCount: card.status === "waiting" && !card.wait ? 1 : 0,
    followUpCount: card.followUps.length,
    nextCheckin: next.band,
    finalDeadline: final.band,
  });
  return { input, validUntil: new Date(Math.min(next.until, final.until)) };
}

// A different key, connection, price or session cannot buy another attempt
// for the same card revision. Only a never-admitted grant may be replaced.
export function semanticKey(companyId: string, issueId: string, cardVersion: number) {
  return planDigest(["card_risk", companyId, issueId, cardVersion]);
}

export function previewDeadline(now: Date, limits: Date[], requested?: string) {
  const end = Math.min(now.getTime() + maxApprovalWindow, ...limits.map((date) => date.getTime()));
  const value = requested ?? new Date(end).toISOString();
  const expires = new Date(value);
  if (!(expires > now && expires.getTime() <= end) || value !== expires.toISOString()) {
    throw conflict("授权期限已变化，请刷新预览");
  }
  return expires;
}

export function signedPreview(
  fields: Omit<ExecutionPreview, "digest">, basis: {
    effectKey: string; userId: string; generation: string; actorRevision: string;
    taskRevision: string; routeRevision: string; commercialRevision: string;
  },
): ExecutionPreview {
  const disclosure = { ...fields, digest: planDigest(["card_risk.v1", fields, basis]) };
  const parsed = executionPreviewSchema.safeParse(disclosure);
  // Reject normalization of operator-supplied labels: what the person sees
  // must be exactly the immutable recipient and location that were bound.
  if (!parsed.success || !isDeepStrictEqual(parsed.data, disclosure)) throw conflict("处理路径已变化");
  return parsed.data;
}

export function pendingGrant(effect: Effect) {
  return (effect.status === "requested" || effect.status === "approved") &&
    !effect.invocationId && !effect.consumedAt && effect.settlement === "none";
}

export function replaceable(effect: Effect, now: Date) {
  return !effect.invocationId && !effect.consumedAt && effect.settlement === "none" &&
    (effect.status === "cancelled" || effect.status === "expired" || (pendingGrant(effect) && effect.expiresAt <= now));
}

// Both command admission and the UI projection use this exact transition set.
// A command receipt claims the one opportunity to dispatch, even if the
// server stops between committing that receipt and acquiring native budgets.
export function executionActions(
  roles: Roles, effect: Effect | undefined, now: Date, blockers: ExecutionBlockReason[], canReview: boolean,
): ExecutionCard["actions"] {
  const actions: ExecutionCard["actions"] = [];
  if (!effect || replaceable(effect, now)) {
    if (roles.isExecutor && !blockers.length) actions.push("authorize");
    return actions;
  }
  if (pendingGrant(effect)) {
    if (roles.isOwner || roles.isExecutor || roles.isReviewer) actions.push("cancel");
    if (!blockers.length && effect.expiresAt > now && !effect.consumeReceiptId) {
      if (roles.isOwner && effect.status === "requested") actions.push("approve");
      if (roles.isExecutor && effect.status === "approved" && effect.approvalReceiptId) actions.push("execute");
    }
  } else if (canReview && effect.status === "succeeded" && effect.candidate && !effect.decision &&
      (roles.isOwner || roles.isExecutor || roles.isReviewer)) {
    actions.push("review");
  }
  return actions;
}
