import type { coordinationFacts } from "@paperclipai/db";
import type { CoordinationCard, CoordinationFact } from "@paperclipai/shared";
import { conflict, HttpError, unprocessable } from "../../errors.js";
import { assertVersion, invisible, type Member } from "./context.js";
import { sameGeneration, type PlanCard } from "./plan-rules.js";
import { checkOpenIssue } from "./responsibility-rules.js";

export type Fact = typeof coordinationFacts.$inferSelect;
type Reviewers = Pick<CoordinationCard, "reviewerUserId" | "ownerUserId">;
type Target = Pick<Fact, "lineId" | "lineVersion" | "cardVersion">;

function reviewerFor(card: Reviewers, author: string) {
  return author === card.reviewerUserId ? card.ownerUserId : card.reviewerUserId;
}

export function requireReviewer(card: Reviewers, author: string, audience?: readonly string[]) {
  const reviewer = reviewerFor(card, author);
  if (reviewer === author) throw conflict("请先指定另一名有权复核的负责人或验收人");
  if (audience && !audience.includes(reviewer)) throw unprocessable("请选择本卡复核人为分享对象");
  return reviewer;
}

// Used after the native Issue write ACL check in the card projection.
export function canReviewIssue(issue: Parameters<typeof checkOpenIssue>[0]) {
  try {
    checkOpenIssue(issue, "reviewFact");
    return true;
  } catch (error) {
    if (error instanceof HttpError && error.status === 409) return false;
    throw error;
  }
}

// Only a conflicting reply to a help request can outlive an independent
// change to the card. The command still has to name the current card version.
export function matchesRevision(row: Pick<Fact, "requestId" | "cardVersion">, version: number) {
  return row.cardVersion === version || (!!row.requestId && row.cardVersion < version);
}

export function assertActive(card: Pick<PlanCard, "status">) {
  if (card.status === "completed" || card.status === "archived") throw conflict("协作卡已结束，无法办理变更");
}

export function inputVersion(card: Pick<PlanCard, "spec">, lineId: string) {
  const matches = card.spec.inputs.filter((item) => item.lineId === lineId);
  return matches.length === 1 ? matches[0].version : undefined;
}

export function assertTarget(card: Pick<PlanCard, "version" | "status" | "spec">, target: Target) {
  assertActive(card);
  assertVersion(card.version, target.cardVersion);
  const version = inputVersion(card, target.lineId);
  if (version === undefined) throw unprocessable("请选择本次授权的唯一明细行");
  assertVersion(version, target.lineVersion);
}

type Audience = Pick<Fact, "authorUserId" | "audienceUserIds" | "generations">;

export function factVisible(fact: Audience, member: Member) {
  return (fact.authorUserId === member.userId || fact.audienceUserIds.includes(member.userId)) &&
    sameGeneration(fact.generations, member);
}

export function isFactReviewer(fact: Audience, card: Reviewers, member: Member) {
  return member.role !== "viewer" && fact.authorUserId !== member.userId &&
    reviewerFor(card, fact.authorUserId) === member.userId && factVisible(fact, member);
}

// No note, conversation, request, membership, or internal reference crosses
// this boundary. Only explicitly shared text and its own review are public to
// this audience, even when the recipient also manages the author's position.
export function projectFact(row: Fact, member: Member, canReview: boolean, canReturn = canReview): CoordinationFact {
  if (!factVisible(row, member)) throw invisible();
  return {
    id: row.id, version: row.version, createdAt: row.createdAt.toISOString(),
    issueId: row.issueId, cardVersion: row.cardVersion, lineId: row.lineId, lineVersion: row.lineVersion,
    authorUserId: row.authorUserId, audienceUserIds: row.audienceUserIds,
    fact: row.fact, status: row.status, reviewedByUserId: row.reviewedByUserId,
    reviewedAt: row.reviewedAt?.toISOString() ?? null, reason: row.reason, canReview, canReturn,
  };
}
