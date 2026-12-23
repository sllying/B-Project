import type {
  CoordinationBinding, CoordinationBoard, CoordinationCardDetail, CoordinationCommand, CoordinationFollowUp,
  CoordinationRequest, QuoteEvidence,
} from "@paperclipai/shared";
import type { CoordinationProps } from "@/hooks/useCoordination";

type Member = CoordinationBoard["members"][number];
export type AssistanceContext = Pick<CoordinationProps, "run" | "pending" | "userId"> & {
  card: CoordinationCardDetail;
  overdue: boolean;
  memberName: (userId: string) => string;
  lineName: (lineId: string) => string;
  currentLine: (lineId: string, version: number) => boolean;
  participants: Member[];
  backup?: CoordinationBinding;
};

export function activeBackup(
  board: Pick<CoordinationBoard, "bindings">,
  card: { issueId: string; spec: Pick<CoordinationCardDetail["spec"], "backupBindingId" | "agentId" | "executorUserId"> },
  now: number,
) {
  return board.bindings.find(binding =>
    binding.id === card.spec.backupBindingId && binding.role === "backup" && !binding.revokedAt &&
    binding.agentId === card.spec.agentId && binding.userId !== card.spec.executorUserId &&
    Date.parse(binding.expiresAt) > now && (!binding.issueId || binding.issueId === card.issueId),
  );
}

export function participantsFor(
  board: Pick<CoordinationBoard, "members">,
  card: Pick<CoordinationCardDetail, "executorUserId" | "ownerUserId" | "reviewerUserId"> & {
    spec: Pick<CoordinationCardDetail["spec"], "audienceUserIds">;
  },
) {
  const allowed = new Set([card.executorUserId, card.ownerUserId, card.reviewerUserId, ...card.spec.audienceUserIds]);
  return board.members.filter(member => allowed.has(member.userId));
}

export function isOpenRequest(request: Pick<CoordinationRequest, "status">) {
  return request.status === "pending" || request.status === "answered" || request.status === "verified";
}

type TransferCard = Pick<CoordinationCardDetail, "reviewerUserId" | "executorUserId"> & {
  spec: Pick<CoordinationCardDetail["spec"], "executorUserId" | "backupBindingId">;
};

export function eligibleTransfer(card: TransferCard, recipient: string) {
  return !!card.spec.backupBindingId && card.spec.executorUserId === card.executorUserId &&
    card.executorUserId !== card.reviewerUserId && recipient !== card.reviewerUserId && recipient !== card.executorUserId;
}

// A conflict on another request does not suspend this one. The card actions
// and the request recipient's actions are independently authorized.
export function requestActionsFor(
  card: TransferCard & Pick<CoordinationCardDetail, "issueId" | "version" | "status" | "managementOnly">,
  request: Pick<CoordinationRequest,
    "issueId" | "cardVersion" | "status" | "hasPendingConflict" | "actions" | "responderUserId"
  >,
  overdue: boolean,
) {
  if (card.managementOnly || card.status === "paused" || request.hasPendingConflict || !isOpenRequest(request) ||
    request.issueId !== card.issueId || request.cardVersion !== card.version) return [];
  return request.actions.filter(action => {
    if (action === "declineTransfer") return true;
    if (overdue) return false;
    return action !== "acceptTransfer" || eligibleTransfer(card, request.responderUserId);
  });
}

type RecoveryRequest = Pick<CoordinationRequest,
  "id" | "version" | "issueId" | "cardVersion" | "kind" | "status" | "canCancel" | "hasPendingConflict" | "evidence"
>;
type RecoveryCard = Pick<CoordinationCardDetail,
  "issueId" | "version" | "status" | "ownerUserId" | "managementOnly" | "actions" |
  "executorUserId" | "pausedFrom" | "wait" | "takeover" | "delivery"
> & { requests: RecoveryRequest[]; spec: Pick<CoordinationCardDetail["spec"], "inputs"> };

// Only the server can determine that a participant, grant or Issue version
// invalidated the request. A missing profile or an empty actions list cannot.
export function recoveryFor(card: RecoveryCard, userId: string) {
  if (card.managementOnly || card.status !== "paused" || card.ownerUserId !== userId ||
    !card.actions.includes("resume") || !card.pausedFrom || !card.takeover?.evidence.length) return null;
  if (card.wait && card.pausedFrom === "waiting" && card.wait.responsibleUserId !== card.executorUserId &&
    !card.requests.some(item => isOpenRequest(item) || item.canCancel)) {
    return { kind: "wait", responsibleUserId: card.wait.responsibleUserId } as const;
  }
  const request = card.requests.find(item => item.canCancel);
  if (!request) return { kind: "resume" } as const;
  if (request.issueId !== card.issueId || request.cardVersion !== card.version ||
    !isOpenRequest(request) || request.hasPendingConflict) return null;
  return {
    kind: request.kind, cancelRequestId: request.id, requestVersion: request.version,
  } as const;
}

export function resumeCommand(
  card: RecoveryCard, userId: string, proof: QuoteEvidence, choices: Pick<FormData, "has">,
): Extract<CoordinationCommand, { action: "resume" }> | string {
  const recovery = recoveryFor(card, userId);
  if (!recovery) return "任务或恢复权限已变化，请刷新后核对。";
  if (!substantive(proof.source) || !substantive(proof.version) ||
    card.spec.inputs.some(row => reusedEvidence(proof, row.evidence)) ||
    card.takeover?.evidence.some(item => reusedEvidence(proof, item)) ||
    card.delivery?.evidence.some(item => reusedEvidence(proof, item)) ||
    card.requests.some(item => isOpenRequest(item) && item.evidence && reusedEvidence(proof, item.evidence)) ||
    (card.wait && reusedEvidence(proof, card.wait.evidence))) return "请提供本次核对的新凭据和版本。";

  const resume = { action: "resume" as const, issueId: card.issueId, expectedVersion: card.version, evidence: proof };
  const cancel = choices.has("cancelRequest");
  if (choices.has("reassignStaleWait")) {
    if (recovery.kind !== "wait" || cancel) return "仅可单独移交普通等待的核对责任，请刷新后重新选择。";
    return { ...resume, reassignStaleWait: true };
  }
  if (recovery.kind === "resume" || recovery.kind === "wait") {
    return cancel ? "中止条件已变化，请刷新后核对。" : resume;
  }
  if (!cancel) return `请确认中止本次失效${recovery.kind === "help" ? "求助" : "转交"}。`;
  return { ...resume, cancelRequestId: recovery.cancelRequestId, requestVersion: recovery.requestVersion };
}

export type FollowUpTarget = Pick<CoordinationFollowUp, "level" | "recipientUserId">;
type FollowUpCard = Pick<CoordinationCardDetail,
  "status" | "ownerUserId" | "executorUserId" | "reviewerUserId" | "version"
> & {
  wait: { responsibleUserId: string } | null;
  requests: Pick<CoordinationRequest, "kind" | "status" | "cardVersion" | "requesterUserId" | "responderUserId">[];
};

/** Targets within an already authorized follow-up. Delivery review is its own queue. */
export function followUpTargets(card: FollowUpCard, backupUserId?: string): FollowUpTarget[] {
  if (card.status === "submitted") return [{ level: "reviewer", recipientUserId: card.reviewerUserId }];
  if (!["assigned", "active", "waiting"].includes(card.status)) return [];
  const help = card.requests.find(request =>
    request.kind === "help" && request.cardVersion === card.version && isOpenRequest(request),
  );
  const responsible = help
    ? help.status === "pending" ? help.responderUserId : help.requesterUserId
    : card.wait?.responsibleUserId ?? card.executorUserId;
  const targets: FollowUpTarget[] = [{ level: "primary", recipientUserId: responsible }];
  // A backup who took over is now the primary recipient. One person gets only
  // one option, even when they are also the owner of the card.
  if (backupUserId && backupUserId !== responsible && backupUserId !== card.ownerUserId) {
    targets.push({ level: "backup", recipientUserId: backupUserId });
  }
  if (card.ownerUserId !== responsible) targets.push({ level: "owner", recipientUserId: card.ownerUserId });
  return targets;
}

function normalized(text: string) {
  return text.normalize("NFKC").replace(/[\p{Cf}\s]/gu, "").toLowerCase();
}

export function substantive(text: string) {
  const value = normalized(text).replace(/[\p{P}\p{S}]/gu, "");
  return /[\p{L}\p{N}]/u.test(value) &&
    !/^(?:已?收到[了啦]?|好的?|知道了?|明白[了啦]?|确认|谢谢|待补[件充]?|待定|不详|未知|无|暂无|是|否|ok(?:ay)?|ack|received|noted|na|tbd|unknown)+$/.test(value);
}

export function reusedEvidence(value: QuoteEvidence, previous: QuoteEvidence) {
  return normalized(value.source) === normalized(previous.source) &&
    normalized(value.version) === normalized(previous.version);
}

export function followUpHistory(previous: CoordinationFollowUp[], checkpoint: number) {
  const purposes = new Map<string, Set<string>>();
  for (const entry of previous) {
    if (entry.checkpointVersion !== checkpoint) continue;
    const seen = purposes.get(entry.recipientUserId) ?? new Set<string>();
    seen.add(normalized(entry.purpose));
    purposes.set(entry.recipientUserId, seen);
  }
  return (target: FollowUpTarget, purpose: string) =>
    purposes.get(target.recipientUserId)?.has(normalized(purpose)) ?? false;
}

export function checkinTime(value: string, limit: string, now: number) {
  const instant = Date.parse(value);
  if (!(instant > now && instant <= Date.parse(limit))) return null;
  return new Date(instant).toISOString();
}
