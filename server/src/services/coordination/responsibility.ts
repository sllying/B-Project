import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import {
  coordinationCards as cards, coordinationFacts as facts, coordinationRequests as requests,
} from "@paperclipai/db";
import type { CoordinationCommand } from "@paperclipai/shared";
import { conflict, unprocessable } from "../../errors.js";
import { assertVersion, invisible, type BoardIssue, type CommandResult, type CoordinationContext } from "./context.js";
import { assertCardAccess, byIssue, lockCard, visible } from "./plan-access.js";
import { checkInputs } from "./plan-delivery.js";
import { sameGeneration } from "./plan-rules.js";
import { requireReviewer } from "./private-policy.js";
import { quoteVersions } from "./private.js";
import { assertNoPendingConflict, checkPair, participant, staleRequest } from "./responsibility-read.js";
import {
  advanceRequest, changeWait, checkAnswer, checkFollowUp, checkOpenIssue, checkRequestTarget,
  inputFor, normalizeReference, requireNewEvidence, requireSubstance, responsibilityActions, sameEvidence,
  type Card, type Request, type RequestCommand,
} from "./responsibility-rules.js";

export { responsibilityBoard, responsibilityDetail } from "./responsibility-read.js";

type Ctx = CoordinationContext;
type Open = Extract<CoordinationCommand, { action: "transfer" | "ask" }>;
type Command = Extract<CoordinationCommand, { action:
  "claim" | "wait" | "resumeWait" | "takeover" | "resume" | "followUp" | Open["action"] | RequestCommand["action"]
}>;

function handles(command: CoordinationCommand): command is Command {
  return ["claim", "transfer", "acceptTransfer", "declineTransfer", "ask", "answer", "verify",
    "resumeHelp", "wait", "resumeWait", "followUp", "takeover", "resume"].includes(command.action);
}

function requestScope(ctx: Ctx, card: Card) {
  return and(eq(requests.companyId, ctx.companyId), eq(requests.issueId, card.issueId));
}

function checkRequestDeadline(ctx: Ctx, card: Card, now: Date) {
  const deadline = new Date(card.spec.finalDeadlineAt);
  if (!(deadline > now)) throw conflict("本次协作请求已过交期，请先核对计划并申请修改");
  ctx.validUntil(deadline);
}

async function checkLine(ctx: Ctx, card: Card, ref: { lineId: string; lineVersion: number }) {
  const line = inputFor(card, ref);
  const linked = await quoteVersions(ctx, card.issueId, [line.lineId]);
  if (linked) {
    const version = linked.get(line.lineId);
    if (!version) throw unprocessable("请选择该工单关联询价的稳定行号");
    assertVersion(version, line.version);
  }
  return line;
}

async function currentRequest(ctx: Ctx, card: Card) {
  const [row] = await ctx.tx.select().from(requests).where(and(
    requestScope(ctx, card), eq(requests.cardVersion, card.version),
    inArray(requests.status, ["pending", "answered", "verified"]),
  )).for("update");
  return row;
}

// These updates share the API's transaction, locked Issue and card. Compare
// versions in the writes as well. A missing row rolls back the other write.
async function saveCard(ctx: Ctx, card: Card, patch: Partial<Card>, now: Date, followUp = false) {
  const change = followUp ? { followUps: patch.followUps }
    : { ...patch, version: card.version + 1, updatedAt: now, followUps: [] };
  const [result] = await ctx.tx.update(cards).set(change)
    .where(and(byIssue(ctx, card.issueId), eq(cards.version, card.version)))
    .returning({ targetId: cards.id, version: cards.version });
  if (!result) throw conflict("卡片已变更，请刷新后重试");
  return result;
}

async function saveRequest(ctx: Ctx, card: Card, request: Request, patch: Partial<Request>, now: Date) {
  const [result] = await ctx.tx.update(requests).set({
    ...patch, version: request.version + 1, cardVersion: card.version + 1, updatedAt: now,
  }).where(and(requestScope(ctx, card), eq(requests.id, request.id), eq(requests.cardVersion, card.version),
    eq(requests.version, request.version), eq(requests.status, request.status)))
    .returning({ targetId: requests.id, version: requests.version });
  if (!result) throw conflict("协作请求已变更，请刷新核对");
  return result;
}

async function openRequest(ctx: Ctx, issue: BoardIssue, card: Card, command: Open) {
  const transfer = command.action === "transfer";
  const question = transfer ? command.reason : command.question;
  requireSubstance(question);
  if (command.responderUserId === ctx.userId) throw unprocessable("不能向自己发起交接或求助");
  const target = await participant(ctx, card, command.responderUserId, transfer);
  if (await currentRequest(ctx, card)) throw conflict("本卡已有待处理的协作请求");
  if (transfer) await checkInputs(ctx, card.issueId, card.spec);
  const input = transfer ? null : await checkLine(ctx, card, command);
  const now = await ctx.now();
  checkRequestDeadline(ctx, card, now);
  const [request] = await ctx.tx.insert(requests).values({
    companyId: ctx.companyId, issueId: card.issueId, issueVersion: issue.statusVersion,
    kind: transfer ? "transfer" : "help", cardVersion: card.version + 1, status: "pending",
    requesterUserId: ctx.userId, responderUserId: target.userId, question,
    generations: { [ctx.userId]: ctx.generation, [target.userId]: target.generation },
    lineId: input?.lineId ?? null, lineVersion: input?.version ?? null,
  }).returning({ targetId: requests.id, version: requests.version });
  if (!request) throw invisible();
  await saveCard(ctx, card, transfer ? {} : { status: "waiting", wait: null }, now);
  return request;
}

async function lateAnswer(
  ctx: Ctx, card: Card, request: Request, command: Extract<RequestCommand, { action: "answer" }>,
) {
  // A concurrent reply may still carry the versions at the original prompt.
  // Never attach an old reply across a different request, card revision or row.
  const behind = request.version - command.requestVersion;
  if (!["answered", "verified", "resumed"].includes(request.status) ||
      !["waiting", "active"].includes(card.status) || request.cardVersion !== card.version ||
      behind < 0 || card.version - command.expectedVersion !== behind ||
      !request.evidence || !request.answer) throw conflict("求助已失效，请刷新核对");
  if (normalizeReference(request.answer) === normalizeReference(command.answer)) throw conflict("本次答复已登记");
  checkAnswer(card, request, command, true);
  const reviewer = requireReviewer(card.spec, ctx.userId);
  const audienceUserIds = [...new Set([request.requesterUserId, ctx.userId, reviewer])];
  const generations = new Map<string, string>();
  for (const id of audienceUserIds) generations.set(id, (await participant(ctx, card, id)).generation);
  const { answer, evidence, lineId, lineVersion } = command;
  const fact = "迟到的不同答复「" + answer + "」 依据「" + evidence.source + "」 版本「" + evidence.version + "」";
  const prior = await ctx.tx.select({ fact: facts.fact }).from(facts).where(and(
    eq(facts.companyId, ctx.companyId), eq(facts.issueId, card.issueId), eq(facts.requestId, request.id),
    eq(facts.authorUserId, ctx.userId),
  ));
  if (prior.some((row) => normalizeReference(row.fact) === normalizeReference(fact))) throw conflict("该答复已列为待核变更");
  const [result] = await ctx.tx.insert(facts).values({
    companyId: ctx.companyId, issueId: card.issueId, cardVersion: card.version,
    requestId: request.id, lineId, lineVersion, authorUserId: ctx.userId, audienceUserIds,
    generations: Object.fromEntries(generations), fact, status: "pending",
  }).returning({ targetId: facts.id, version: facts.version });
  return result;
}

async function actOnRequest(
  ctx: Ctx, issue: BoardIssue, card: Card, command: RequestCommand, replay?: CommandResult,
) {
  const [request] = await ctx.tx.select().from(requests).where(and(
    requestScope(ctx, card), eq(requests.id, command.requestId),
  )).for("update");
  if (!request) throw invisible();
  checkRequestTarget(request, ctx.userId, command);
  await checkPair(ctx, card, request);
  if (replay) {
    if (replay.targetId !== request.id) {
      const [fact] = await ctx.tx.select({ generations: facts.generations }).from(facts).where(and(
        eq(facts.companyId, ctx.companyId), eq(facts.issueId, card.issueId), eq(facts.id, replay.targetId),
        eq(facts.requestId, request.id), eq(facts.authorUserId, ctx.userId),
      ));
      if (!fact || !sameGeneration(fact.generations, ctx.member)) throw invisible();
    }
    return replay;
  }
  checkOpenIssue(issue, command.action);
  assertVersion(issue.statusVersion, request.issueVersion);
  if ("lineId" in command) await checkLine(ctx, card, command);
  if (command.action === "answer" && request.status !== "pending") {
    return lateAnswer(ctx, card, request, command);
  }
  if (command.action === "verify" || command.action === "resumeHelp") {
    await assertNoPendingConflict(ctx, card.issueId, request.id);
  }
  if (command.action === "acceptTransfer") await checkInputs(ctx, card.issueId, card.spec);
  const now = await ctx.now();
  if (command.action !== "declineTransfer") checkRequestDeadline(ctx, card, now);
  const next = advanceRequest(card, request, ctx.userId, command, now);
  const result = await saveRequest(ctx, card, request, next.request, now);
  await saveCard(ctx, card, next.card, now);
  return result;
}

async function replayCard(ctx: Ctx, card: Card, command: Exclude<Command, RequestCommand>, replay: CommandResult) {
  if ("responderUserId" in command) {
    const [request] = await ctx.tx.select().from(requests).where(and(
      requestScope(ctx, card), eq(requests.id, replay.targetId), eq(requests.requesterUserId, ctx.userId),
      eq(requests.responderUserId, command.responderUserId),
    )).for("share");
    if (!request) throw invisible();
    await checkPair(ctx, card, request);
  } else {
    if (replay.targetId !== card.id) throw invisible();
    const owner = card.spec.ownerUserId === ctx.userId;
    const executor = card.executorUserId === ctx.userId;
    if (command.action === "followUp") {
      if (!owner && !executor) throw invisible();
      await participant(ctx, card, command.recipientUserId, command.level === "backup");
    } else if (command.action === "takeover" || command.action === "resume") {
      if (!owner) throw invisible();
    } else if (!executor) throw invisible();
    if (command.action === "wait") await participant(ctx, card, command.wait.responsibleUserId);
  }
  return replay;
}

async function restoreTakeover(
  ctx: Ctx, issue: BoardIssue, card: Card, request: Request | undefined,
  command: Extract<Command, { action: "resume" }>, now: Date,
) {
  if (request && command.reassignStaleWait) throw conflict("当前仍有协作请求，不能移交普通等待");
  const patch = changeWait(card, command, now);
  if (command.cancelRequestId !== undefined || command.requestVersion !== undefined) {
    if (!request || request.id !== command.cancelRequestId || command.requestVersion === undefined) throw invisible();
    assertVersion(request.version, command.requestVersion);
  }
  if (!request) {
    await participant(ctx, card, card.executorUserId);
    const wait = card.wait;
    if (wait && wait.responsibleUserId !== card.executorUserId) {
      // Only a definite loss of access permits reassignment. Keep the former
      // participant's failed checks out of the transaction's final ACL check.
      const scope = ctx.fork();
      const responsible = await visible(() => participant(scope, card, wait.responsibleUserId));
      if (responsible) {
        if (command.reassignStaleWait) throw conflict("原等待责任人仍有权限，请直接恢复等待");
        scope.accept();
      } else if (!command.reassignStaleWait) {
        throw conflict("原等待责任人已无权限，请确认移交给现执行人核对");
      }
    }
    return saveCard(ctx, card, patch, now);
  }
  if (card.wait || request.requesterUserId !== card.executorUserId ||
      card.pausedFrom !== (request.kind === "help" ? "waiting" : "active")) throw invisible();
  if (request.evidence && sameEvidence(request.evidence, command.evidence)) {
    throw conflict("请另附接管核对记录，求助答复须单独核实");
  }
  const stale = await staleRequest(ctx, issue, card, request, now);
  if (!command.cancelRequestId) {
    if (stale) throw conflict("协作请求已失效，请核对后明确中止该请求");
    checkRequestDeadline(ctx, card, now);
    await saveRequest(ctx, card, request, {}, now);
    return saveCard(ctx, card, patch, now);
  }
  if (!stale) throw conflict("该协作请求仍有效，请按原步骤恢复");
  if (request.kind === "help") {
    await assertNoPendingConflict(ctx, card.issueId, request.id);
    // Neither the abandoned answer nor the owner's reconciliation counts as
    // resolving this line. The executor must supply fresh independent proof.
    patch.wait = {
      dependency: "原求助已中止，请重新核对明细行 " + request.lineId,
      responsibleUserId: card.executorUserId, evidence: command.evidence,
      nextCheckinAt: card.spec.nextCheckinAt, finalDeadlineAt: card.spec.finalDeadlineAt,
    };
  }
  const scope = ctx.fork();
  if (await visible(() => participant(scope, card, card.executorUserId))) scope.accept();
  else {
    // A departed executor cannot be reinstated by cancelling a request.
    // Keep the takeover in force until the plan is explicitly reauthorized.
    patch.status = "paused";
    patch.pausedFrom = card.pausedFrom;
  }
  await saveRequest(ctx, card, request, { status: "cancelled" }, now);
  return saveCard(ctx, card, patch, now);
}

export async function responsibilityCommand(
  ctx: Ctx, command: CoordinationCommand, replay?: CommandResult,
): Promise<CommandResult | null> {
  if (!handles(command)) return null;
  const issue = await ctx.issue(command.issueId, true);
  const card = await lockCard(ctx, issue.id);
  if (!card || !sameGeneration(card.generations, ctx.member)) throw invisible();
  await assertCardAccess(ctx, card, ctx.member);
  if (issue.goalId && issue.goalId !== card.goalId) throw conflict("工单目标已变化，请核对授权范围");
  if ("requestId" in command) return actOnRequest(ctx, issue, card, command, replay);
  if (replay) return replayCard(ctx, card, command, replay);

  checkOpenIssue(issue, command.action);
  assertVersion(card.version, command.expectedVersion);
  if (!responsibilityActions(card, ctx.userId).includes(command.action)) throw invisible();
  if (command.action === "claim") {
    if (card.executorUserId !== card.spec.executorUserId || card.claimedAt) throw invisible();
    await checkInputs(ctx, card.issueId, card.spec);
    const now = await ctx.now();
    return saveCard(ctx, card, { status: "active", claimedAt: now }, now);
  }
  if (command.action === "transfer" || command.action === "ask") return openRequest(ctx, issue, card, command);

  const request = await currentRequest(ctx, card);
  if (command.action === "followUp") {
    const { level, recipientUserId, checkpointVersion, purpose } = command;
    if (request) {
      assertVersion(issue.statusVersion, request.issueVersion);
      if (request.lineId && request.lineVersion) {
        await checkLine(ctx, card, { lineId: request.lineId, lineVersion: request.lineVersion });
      }
    }
    const now = await ctx.now();
    checkFollowUp(card, request, command, now);
    await participant(ctx, card, recipientUserId, level === "backup");
    // Pure workbench reminder. Keep both versions stable, so that a reminder
    // cannot invalidate its own checkpoint or create a new opportunity to send.
    const reminder = { level, recipientUserId, checkpointVersion, purpose, createdAt: now.toISOString() };
    return saveCard(ctx, card, { followUps: [...card.followUps, reminder] }, now, true);
  }
  if (command.action === "wait") {
    if (request) throw conflict("请先处理当前交接");
    await participant(ctx, card, command.wait.responsibleUserId);
    ctx.validUntil(new Date(command.wait.nextCheckinAt));
  }
  const now = await ctx.now();
  if (command.action === "resume") return restoreTakeover(ctx, issue, card, request, command, now);
  const patch = changeWait(card, command, now);
  if (command.action === "resumeWait") {
    // An unverified answer from an abandoned request is never fresh proof
    // for the replacement manual check, even across a second pause.
    const previous = await ctx.tx.select({ evidence: requests.evidence }).from(requests).where(and(
      requestScope(ctx, card), eq(requests.kind, "help"), eq(requests.status, "cancelled"),
      eq(requests.requesterUserId, ctx.userId), isNotNull(requests.evidence),
      sql`${requests.generations} ->> ${ctx.userId}::text = ${ctx.generation}`,
    ));
    requireNewEvidence(command.evidence, previous.flatMap((row) => row.evidence ? [row.evidence] : []));
  }
  if (request && command.action === "takeover") {
    // Pausing preserves the same outstanding request without answering it.
    await saveRequest(ctx, card, request, {}, now);
  }
  return saveCard(ctx, card, patch, now);
}
