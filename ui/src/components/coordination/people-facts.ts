import type { CoordinationBoard, CoordinationCardDetail, CoordinationCommand, CoordinationFact, CoordinationNote } from "@paperclipai/shared";
import { activeBackup, participantsFor, substantive } from "./assistance-rules";
import { activeBinding } from "./people-scope";

type Issue = CoordinationBoard["issues"][number];
type QuoteRow = NonNullable<Issue["quoteLines"]>[number];

// Mirror the executor branches of assertCardAccess. The server still checks
// the frozen member generation and issue access for every selected recipient.
function factRecipients(board: CoordinationBoard, detail: CoordinationCardDetail, now: number) {
  const { spec, issueId, executorUserId } = detail;
  const primary = spec.bindingId && board.bindings.find(binding => binding.id === spec.bindingId);
  const originalAllowed = spec.bindingId === null ? spec.agentId === null :
    !!primary && primary.userId === spec.executorUserId && primary.agentId === spec.agentId
    && (primary.role === "primary" || primary.role === "use") && activeBinding(primary, now)
    && (primary.issueId === null || primary.issueId === issueId);
  const backup = activeBackup(board, detail, now);
  const backupId = backup && (!primary || primary.position === backup.position) ? backup.userId : null;
  const audienceUserIds = [...spec.audienceUserIds, spec.executorUserId];
  if (backupId) audienceUserIds.push(backupId);
  const { ownerUserId, reviewerUserId } = detail;
  return participantsFor(board, { ownerUserId, reviewerUserId, executorUserId, spec: { audienceUserIds } }).filter(({ userId }) => {
    if (userId === board.userId) return false;
    if (userId === spec.executorUserId) return originalAllowed;
    return userId !== executorUserId || userId === backupId;
  });
}

export function factScope(board: CoordinationBoard, detail: CoordinationCardDetail, now = Date.now()) {
  const issue = detail.managementOnly ? undefined : board.issues.find(item => item.id === detail.issueId);
  const reviewer = board.userId === detail.reviewerUserId ? detail.ownerUserId : detail.reviewerUserId;
  const recipients = issue ? factRecipients(board, detail, now) : [];
  const recipientIds = new Set(recipients.map(member => member.userId));
  const quotes = new Map<string, QuoteRow>(issue?.quoteLines?.map(row => [row.id, row]));
  const lines = new Map((issue ? detail.spec.inputs : []).map(row => [row.lineId, row]));
  function matches(lineId: string, version: number) {
    return !!issue && lines.get(lineId)?.version === version &&
      (issue.quoteLines === null || quotes.get(lineId)?.version === version);
  }

  return { userId: board.userId, issueId: issue?.id, reviewer, recipients, recipientIds, lines, quotes, matches };
}

export function reviewFact(detail: CoordinationCardDetail, fact: CoordinationFact, scope: ReturnType<typeof factScope>) {
  if (detail.managementOnly || fact.issueId !== detail.issueId || fact.issueId !== scope.issueId
    || fact.status !== "pending" || fact.authorUserId === scope.userId || !fact.audienceUserIds.includes(scope.userId)
    || (!fact.canReview && !fact.canReturn)) return null;

  // A late answer may still be returned when its original row is obsolete.
  const canVerify = fact.canReview && scope.matches(fact.lineId, fact.lineVersion);
  function command(decision: unknown, reason: string): Extract<CoordinationCommand, { action: "reviewFact" }> | string {
    if (decision !== "verify" && decision !== "return") return "请选择核对结论。";
    if (decision === "verify" && !canVerify) return "当前仅可退回这项提议。";
    if (!substantive(reason)) return "请填写具体依据或需补充的内容。";
    return {
      action: "reviewFact", issueId: fact.issueId, expectedVersion: detail.version,
      factId: fact.id, factVersion: fact.version, decision, reason: reason.trim(),
    };
  }
  return { canVerify, command };
}

export type ShareInput = {
  issueId: string;
  expectedVersion: number;
  lineId: string;
  lineVersion: number;
  fact: string;
  audienceUserIds: string[];
};

function compact(value: string) {
  return value.normalize("NFKC").replace(/[\p{Cf}\s\p{P}]/gu, "").toLowerCase();
}

export function proposeFact(
  note: CoordinationNote,
  detail: CoordinationCardDetail,
  scope: ReturnType<typeof factScope>,
  input: ShareInput,
): Extract<CoordinationCommand, { action: "proposeFact" }> | string {
  const { issueId, expectedVersion, lineId, lineVersion, audienceUserIds } = input;
  if (detail.managementOnly || detail.issueId !== issueId || scope.issueId !== issueId
    || detail.version !== expectedVersion || !detail.actions.includes("proposeFact")) {
    return "任务或权限已变化，请重新选择任务。";
  }
  if (!scope.matches(lineId, lineVersion)) return "请选择仍在当前任务范围内的明细行和版本。";
  if (!audienceUserIds.includes(scope.reviewer) || audienceUserIds.some(id => !scope.recipientIds.has(id))) {
    return "请勾选有权复核的成员，并重新核对受众。";
  }
  const fact = input.fact.trim();
  if (!substantive(fact)) return "请另写本次需要核对的一项事实。";
  // Match private-notes: a short reference or quantity can legitimately
  // recur inside a newly written summary. Never accept a verbatim note.
  const source = compact(note.content);
  const summary = compact(fact);
  if (source === summary || (source.length >= 8 && !/^\p{N}+$/u.test(source) && summary.includes(source))) {
    return "请单独概括必要事实，不能转发整条私人笔记。";
  }
  // Allowlist the fields explicitly. The source stays private, including on retries.
  return {
    action: "proposeFact", issueId, expectedVersion, lineId, lineVersion, audienceUserIds, fact,
    noteId: note.id, conversationId: note.conversationId,
  };
}
