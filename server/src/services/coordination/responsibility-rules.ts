import type { coordinationCards, coordinationRequests } from "@paperclipai/db";
import type {
  CoordinationAction, CoordinationBoard, CoordinationCard, CoordinationCommand, CoordinationItem,
  CoordinationRequest, CoordinationWait, QuoteEvidence,
} from "@paperclipai/shared";
import { assertVersion, invisible, type BoardIssue } from "./context.js";
import { conflict, unprocessable } from "../../errors.js";

export type Card = typeof coordinationCards.$inferSelect;
export type Request = typeof coordinationRequests.$inferSelect;

// For an already-authorized participant. Request-specific actions are attached
// to the request, never to the card or the company-wide issue list.
export function responsibilityActions(card: Card, userId: string): CoordinationAction[] {
  const owner = userId === card.spec.ownerUserId;
  const executor = userId === card.executorUserId;
  if (card.status === "paused") return owner ? ["resume"] : [];
  if (!["assigned", "active", "waiting", "submitted"].includes(card.status)) return [];
  const actions: CoordinationAction[] = [];
  if (executor) {
    if (card.status === "assigned") actions.push("claim");
    if (card.status === "active" && card.claimedAt) {
      if (card.spec.backupBindingId && userId === card.spec.executorUserId) actions.push("transfer");
      actions.push("ask", "wait");
    }
    if (card.status === "waiting" && card.wait) actions.push("resumeWait");
  }
  if (owner || executor) actions.push("followUp");
  if (owner && card.status !== "submitted") actions.push("takeover");
  return actions;
}

export function checkOpenIssue(
  issue: Pick<BoardIssue, "status" | "checkoutRunId" | "executionRunId" | "claimTokenHash">,
  action?: CoordinationAction,
) {
  if (!["backlog", "todo", "in_progress", "in_review", "blocked"].includes(issue.status)) {
    throw conflict("工单已结束，无法继续协作");
  }
  if (action !== "takeover" && (issue.checkoutRunId || issue.executionRunId || issue.claimTokenHash)) {
    throw conflict("工单仍有运行或签出记录，请先在原工单核对");
  }
}

export function normalizeReference(text: string) {
  return text.normalize("NFKC").replace(/[\p{Cf}\s]/gu, "").toLowerCase();
}

export function requireSubstance(...fields: string[]) {
  for (const field of fields) {
    const value = normalizeReference(field).replace(/[\p{P}\p{S}]/gu, "");
    if (!/[\p{L}\p{N}]/u.test(value) ||
      /^(?:已?收到[了啦]?|好的?|知道了?|明白[了啦]?|确认|谢谢|待补[件充]?|待定|不详|未知|无|暂无|是|否|ok(?:ay)?|ack|received|noted|na|tbd|unknown)+$/.test(value)) {
      throw unprocessable("请填写与本次事项有关的具体内容与依据，不能只确认收到");
    }
  }
}

export function sameEvidence(left: QuoteEvidence, right: QuoteEvidence) {
  return normalizeReference(left.source) === normalizeReference(right.source) &&
    normalizeReference(left.version) === normalizeReference(right.version);
}

export function requireNewEvidence(evidence: QuoteEvidence, existing: readonly QuoteEvidence[]) {
  requireSubstance(evidence.source, evidence.version);
  if (existing.some((ref) => sameEvidence(ref, evidence))) {
    throw conflict("该证据版本已登记，请提供新的依据");
  }
}

export function inputFor(card: Card, ref: { lineId: string; lineVersion: number }) {
  const line = card.spec.inputs.find((row) => row.lineId === ref.lineId);
  if (!line) throw unprocessable("请选择本卡已授权的输入行");
  assertVersion(line.version, ref.lineVersion);
  return line;
}

export function checkWait(card: Card, wait: CoordinationWait, now: Date) {
  requireSubstance(wait.dependency, wait.evidence.source, wait.evidence.version);
  const checkin = Date.parse(wait.nextCheckinAt);
  if (Date.parse(wait.finalDeadlineAt) !== Date.parse(card.spec.finalDeadlineAt) ||
      !(now.getTime() < checkin && checkin <= Date.parse(card.spec.nextCheckinAt))) {
    throw conflict("复查须在当前时间之后且不超过已授权检查点，调整交期请申请修改");
  }
}

export function requestActions(
  card: Pick<Card, "version" | "status" | "executorUserId" | "spec">,
  request: Pick<Request, "kind" | "status" | "requesterUserId" | "responderUserId" | "cardVersion">,
  userId: string,
): CoordinationAction[] {
  if (card.version !== request.cardVersion || card.executorUserId !== request.requesterUserId) return [];
  const responder = userId === request.responderUserId;
  if (request.kind === "transfer") {
    return responder && userId !== card.spec.reviewerUserId && card.status === "active" && request.status === "pending"
      ? ["acceptTransfer", "declineTransfer"] : [];
  }
  if (card.status !== "waiting") return [];
  if (responder && request.status === "pending") return ["answer"];
  if (userId === request.requesterUserId && request.status === "answered") return ["verify"];
  if (userId === request.requesterUserId && request.status === "verified") return ["resumeHelp"];
  return [];
}

export function checkAnswer(
  card: Card, request: Request, command: Extract<CoordinationCommand, { action: "answer" }>,
  late = false,
) {
  const input = inputFor(card, command);
  requireSubstance(command.answer);
  const value = normalizeReference(command.answer);
  if (value === normalizeReference(request.question) || value === normalizeReference(input.lineId) ||
      /^(?:无关|不相关|不知道|再说|同上|同意|见上|详见附件|unrelated|test)$/u.test(value) ||
      (/型号/u.test(request.question) && !/[a-z0-9]/u.test(value)) ||
      (/数量/u.test(request.question) && !/[0-9]/u.test(value))) {
    throw unprocessable("请按该行所问内容填写具体答复并附上依据");
  }
  const other = card.progressEvidence.filter((ref) => !late || !request.evidence || !sameEvidence(request.evidence, ref));
  requireNewEvidence(command.evidence, [
    ...card.spec.inputs.map((row) => row.evidence), ...(card.delivery?.evidence ?? []), ...other,
  ]);
}

export function checkRequestTarget(
  request: Request, userId: string,
  command: Extract<CoordinationCommand, { requestId: string }>,
) {
  const actor = command.action === "verify" || command.action === "resumeHelp"
    ? request.requesterUserId : request.responderUserId;
  if (actor !== userId || request.id !== command.requestId || request.issueId !== command.issueId ||
      request.requesterUserId === request.responderUserId) throw invisible();
  if ("lineId" in command) {
    if (request.kind !== "help" || command.lineId !== request.lineId ||
        command.lineVersion !== request.lineVersion) throw invisible();
  } else if (request.kind !== "transfer") throw invisible();
}

export function checkFollowUp(
  card: Card, request: Pick<CoordinationRequest, "kind" | "status" | "requesterUserId" | "responderUserId"> | undefined,
  command: Extract<CoordinationCommand, { action: "followUp" }>, now: Date,
) {
  assertVersion(card.version, command.checkpointVersion);
  requireSubstance(command.purpose);
  if (now.getTime() < Date.parse(card.wait?.nextCheckinAt ?? card.spec.nextCheckinAt)) {
    throw conflict("尚未到复查时间");
  }
  const { level, recipientUserId } = command;
  if (card.status === "submitted") {
    if (level !== "reviewer" || recipientUserId !== card.spec.reviewerUserId) throw invisible();
  } else {
    const responsible = request?.kind === "help"
      ? (request.status === "pending" ? request.responderUserId : request.requesterUserId)
      : card.wait?.responsibleUserId ?? card.executorUserId;
    if (!["assigned", "active", "waiting"].includes(card.status) || level === "reviewer" ||
        (level === "primary" && recipientUserId !== responsible) ||
        (level === "owner" && recipientUserId !== card.spec.ownerUserId) ||
        (level === "backup" && !card.spec.backupBindingId)) throw invisible();
  }
  if (card.followUps.some((item) => item.checkpointVersion === command.checkpointVersion &&
      item.recipientUserId === recipientUserId &&
      normalizeReference(item.purpose) === normalizeReference(command.purpose))) {
    throw conflict("本检查点已登记该追办");
  }
}

export type RequestCommand = Extract<CoordinationCommand, { requestId: string }>;

// A pending transfer leaves the executor unchanged. A help request never sets
// the executor, even after the evidence has been verified.
export function advanceRequest(
  card: Card, request: Request, userId: string, command: RequestCommand, now: Date,
): { card: Partial<Card>; request: Partial<Request> } {
  checkRequestTarget(request, userId, command);
  assertVersion(card.version, command.expectedVersion);
  assertVersion(request.cardVersion, card.version);
  assertVersion(request.version, command.requestVersion);
  if (command.action === "acceptTransfer" && userId === card.spec.reviewerUserId) throw invisible();
  if (!requestActions(card, request, userId).includes(command.action)) {
    throw conflict("该请求已处理或不在当前步骤");
  }
  if (command.action === "acceptTransfer") {
    if (!card.spec.backupBindingId || request.requesterUserId !== card.spec.executorUserId) throw invisible();
    return {
      card: { executorUserId: userId, claimedAt: now },
      request: { status: "accepted", answeredAt: now },
    };
  }
  if (command.action === "declineTransfer") {
    requireSubstance(command.reason);
    return { card: {}, request: { status: "declined", answer: command.reason, answeredAt: now } };
  }
  if (card.wait) throw conflict("当前事项为普通等待");
  inputFor(card, command);
  if (command.action === "answer") {
    checkAnswer(card, request, command);
    return {
      card: {},
      request: { status: "answered", answer: command.answer, evidence: command.evidence, answeredAt: now },
    };
  }
  const { answer, evidence } = request;
  if (!answer || !evidence || !request.answeredAt) throw conflict("答复或证据不完整");
  if (command.action === "verify") {
    checkAnswer(card, request, { ...command, action: "answer", answer, evidence });
    return {
      card: { progressEvidence: [...card.progressEvidence, evidence], lastProgressAt: now },
      request: { status: "verified", verifiedAt: now },
    };
  }
  if (!request.verifiedAt || !card.progressEvidence.some((ref) => sameEvidence(ref, evidence))) {
    throw conflict("请先核实本次答复与证据版本");
  }
  return {
    card: { status: "active", lastProgressAt: now },
    request: { status: "resumed", resumedAt: now },
  };
}

export function changeWait(
  card: Card, command: Extract<CoordinationCommand, { action: "wait" | "resumeWait" | "takeover" | "resume" }>, now: Date,
): Partial<Card> {
  if (command.action === "wait") {
    checkWait(card, command.wait, now);
    return { status: "waiting", wait: command.wait };
  }
  if (command.action === "takeover") {
    const { lastCheckpoint, evidence } = command.takeover;
    requireSubstance(lastCheckpoint);
    if (!evidence.length) throw unprocessable("请为最后完成的节点提供核对依据");
    for (const ref of evidence) requireSubstance(ref.source, ref.version);
    return { status: "paused", pausedFrom: card.status, takeover: command.takeover };
  }
  const previous = [...card.progressEvidence, ...card.spec.inputs.map((row) => row.evidence)];
  if (card.delivery) previous.push(...card.delivery.evidence);
  if (card.wait) previous.push(card.wait.evidence);
  if (card.takeover) previous.push(...card.takeover.evidence);
  requireNewEvidence(command.evidence, previous);
  const progressEvidence = [...card.progressEvidence, command.evidence];
  if (command.action === "resumeWait") {
    if (!card.wait) throw conflict("请先核实求助答复，不能直接解除等待");
    return { status: "active", wait: null, progressEvidence, lastProgressAt: now };
  }
  if (!card.takeover?.evidence.length || !card.pausedFrom ||
      !["assigned", "active", "waiting"].includes(card.pausedFrom)) {
    throw conflict("请先核对接管前的节点与证据");
  }
  if (command.reassignStaleWait) {
    if (card.status !== "paused" || card.pausedFrom !== "waiting" || !card.wait ||
        card.wait.responsibleUserId === card.executorUserId ||
        command.cancelRequestId !== undefined || command.requestVersion !== undefined) {
      throw conflict("仅可将暂停中的普通等待移交给现执行人核对");
    }
    // The dependency, its evidence and its deadlines survive the handoff.
    // Only a later resumeWait with independent proof can record progress.
    return {
      status: "waiting", pausedFrom: null, progressEvidence,
      wait: { ...card.wait, responsibleUserId: card.executorUserId },
    };
  }
  // Aborting a stale request neither establishes progress nor resolves its
  // unknown effects. The owner's independent record stays with the evidence.
  if (command.cancelRequestId) return { status: card.pausedFrom, pausedFrom: null, progressEvidence };
  // Retain the package including unknown outcomes for human reconciliation.
  // Restoring a step does not rerun it, settle unknown effects or clear a wait.
  return { status: card.pausedFrom, pausedFrom: null, progressEvidence, lastProgressAt: now };
}

export type Work = Pick<CoordinationBoard, "todo" | "waiting">;
type Pending = Pick<Request, "id" | "kind" | "status" | "requesterUserId" | "responderUserId" | "cardVersion">;

// Keep the board free of request text, scope, evidence, answers and recipients.
export function classifyWork(
  work: Work, card: CoordinationCard, userId: string, dependency: string | null, reminded: boolean,
  request?: Pending,
) {
  const { issueId, status, id, nextCheckinAt: dueAt } = card;
  const executor = card.executorUserId === userId;
  const owner = card.ownerUserId === userId;
  const add = (mine: boolean, kind: CoordinationItem["kind"], targetId = id) =>
    (mine ? work.todo : work.waiting).push({ issueId, targetId, kind, dueAt });
  if (status === "completed" || status === "archived") return;
  if (status === "accepted") {
    if (owner) add(true, "complete");
    return;
  }
  if (status === "paused") {
    if (owner || executor) add(owner, "takeover");
    return;
  }
  if (reminded) add(true, "followUp");
  if (status === "submitted") {
    if (card.reviewerUserId === userId) add(true, "review");
    else if (owner || executor) add(false, "review");
    return;
  }
  if (status === "assigned" && (owner || executor)) add(executor, "claim");
  if (status === "active" && (owner || executor)) add(executor, "execute");
  if (status === "waiting" && dependency && (executor || owner || dependency === userId)) {
    add(dependency === userId, "wait");
  }
  if (request?.cardVersion !== card.version || request.requesterUserId !== card.executorUserId ||
      (userId !== request.requesterUserId && userId !== request.responderUserId)) {
    if (status === "waiting" && !dependency && (owner || executor)) add(false, "wait");
    return;
  }
  if (status === "active" && request.kind === "transfer" && request.status === "pending") {
    add(!executor, "transfer", request.id);
  }
  if (status === "waiting" && request.kind === "help") {
    if (request.status === "pending") add(!executor, "help", request.id);
    if (request.status === "answered") add(executor, "verify", request.id);
    if (request.status === "verified") add(executor, "resume", request.id);
  }
}
