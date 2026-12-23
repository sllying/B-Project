import type {
  CoordinationAction, CoordinationBoard, CoordinationCardDetail, CoordinationItem, CoordinationProposal, CoordinationRequest,
} from "@paperclipai/shared";
import { coordinationStatusLabel } from "@/hooks/useCoordination";
import { isOpenRequest, participantsFor, recoveryFor, requestActionsFor } from "./assistance-rules";
import { factScope, reviewFact } from "./people-facts";
import { journeyTarget, recoveryTarget, type JourneyTarget } from "./WorkJourneyTarget";
import {
  canComplete, canRequest, operation, outdatedInputs, planIndex, proposalBlocks, proposalReview, signed, validReviewActors, type PlanNames,
} from "./plan-model";

export const destinations = {
  claim: ["assistance", "认领任务"],
  ask: ["assistance", "按行求助"],
  transfer: ["assistance", "处理转交"],
  answer: ["assistance", "答复求助"],
  verify: ["assistance", "核实答复"],
  resumeHelp: ["assistance", "恢复此行"],
  resumeWait: ["assistance", "解除等待"],
  takeover: ["assistance", "暂停并接管"],
  resume: ["assistance", "核对接管资料"],
  submit: ["plans", "填写交付材料"],
  review: ["plans", "验收交付"],
  returnDelivery: ["plans", "核对退回"],
  complete: ["plans", "核对完成条件"],
  approval: ["plans", "办理授权"],
  returnProposal: ["plans", "核对退回申请"],
  fact: ["people", "核对事实"],
} as const;
export type JourneyAction = keyof typeof destinations;

function requestStep(request: CoordinationRequest) {
  if (request.kind === "transfer") return ["transfer", "转交待接收", "处理转交"] as const;
  if (request.status === "answered") return ["verify", "答复待核实", "核实答复与凭据"] as const;
  if (request.status === "verified") return ["resume", "已核实，待恢复", "恢复此行"] as const;
  return ["help", "求助待答复", "补充答复与凭据"] as const;
}

// A queue item assigns responsibility, never write access. Request actions
// belong to the addressed row, independently of the card's action list.
export function workJourney(board: CoordinationBoard, card: CoordinationCardDetail, memberName: (id: string) => string, now: number) {
  const { issueId, status, executorUserId, ownerUserId, reviewerUserId } = card;
  const summary = board.cards.find(item => item.issueId === issueId);
  const issue = board.issues.find(item => item.id === issueId);
  if (!issue || !summary || summary.id !== card.id || summary.version !== card.version || summary.status !== status ||
    summary.managementOnly !== card.managementOnly ||
    [board.accessExpiresAt, card.accessExpiresAt].some(value => value !== null && !(Date.parse(value) > now))) return null;

  const closed = status === "completed" || status === "archived";
  let stage = closed ? 5 : status === "accepted" ? 4 : status === "submitted" ? 3 :
    status === "assigned" || (!card.managementOnly && status === "paused" && card.pausedFrom === "assigned") ? 0 : 1;
  const steps = ["认领", "执行", "交付", "验收", "完成授权", closed ? coordinationStatusLabel[status] : "完成"];
  const actions: JourneyTarget[] = [];
  let title = coordinationStatusLabel[status];
  let next = "";
  let notice = "";
  if (card.managementOnly) return { steps, stage, title, next: "仅显示管理摘要", notice, actions, requestId: undefined };
  const returned = card.decision?.decision === "return";
  if (card.claimedAt) steps[0] = card.spec.executorUserId === executorUserId ? "已认领" : "已承接";
  if (returned) {
    steps[2] = "待重交";
    steps[3] = "验收退回";
  } else if (card.delivery) steps[2] = "已交付";
  if (signed(card)) steps[3] = "已签收";
  if (closed) {
    next = status === "completed" ? "责任卡已获完成授权。" :
      card.hasPendingConflict ? "未决冲突已保留，归档不代表签收。" : "流转已结束，归档不代表完成。";
    return { steps, stage, title, next, notice, actions, requestId: undefined };
  }

  const user = board.userId;
  const can = (action: CoordinationAction) => summary.actions.includes(action) && card.actions.includes(action);
  const mine = board.todo.filter(item => item.issueId === issueId);
  const waiting = board.waiting.filter(item => item.issueId === issueId);
  function name(id: string) {
    if (id === user) return "你";
    const label = memberName(id);
    return /[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/i.test(label) ? "相关成员" : label;
  }
  function due(kind: CoordinationItem["kind"], id: string, verb: string, targetId = card.id) {
    const matches = (item: CoordinationItem) => item.targetId === targetId && item.kind === kind;
    if (id === user && mine.some(matches)) return `待你${verb}`;
    return `${waiting.some(matches) ? "等待" : "由"} ${name(id)} ${verb}`;
  }
  const lines: PlanNames["lines"] = new Map();
  if (issue.quoteLines) lines.set(issueId, new Map(issue.quoteLines.map(row => [row.id, row])));
  const stale = outdatedInputs(card.spec, issueId, { lines }).length > 0;
  const overdue = Date.parse(card.finalDeadlineAt) <= now;
  const validReview = validReviewActors(card) && (executorUserId !== reviewerUserId || board.roles.includes("owner"));
  // The personal queue and the panels can have different orders. Keep the
  // same row through projection, navigation and focus, even after a refresh.
  const requests = card.requests.filter(row => row.issueId === issueId && row.cardVersion === card.version &&
    row.requesterUserId === executorUserId && isOpenRequest(row));
  const relevant = (row: CoordinationRequest) => row.kind === "transfer" ? status === "active" : status === "waiting";
  const byRequest = new Map(requests.map(row => [row.id, row]));
  function matchesRequest(item: CoordinationItem) {
    if (!["transfer", "help", "verify", "resume"].includes(item.kind)) return false;
    const row = byRequest.get(item.targetId);
    return !!row && relevant(row) && requestStep(row)[0] === item.kind;
  }
  const queued = mine.find(matchesRequest);
  const referenced = queued ?? waiting.find(matchesRequest);
  const request = referenced ? byRequest.get(referenced.targetId) : requests.find(relevant);
  // An obsolete proposal can still be returned after it stops occupying the
  // issue's slot. Only occupancy prevents starting a fresh application.
  const relevantProposal = (p: CoordinationProposal) => p.issueId === issueId &&
    (proposalBlocks(p, now) || (p.status === "superseded" && p.canReturn && Date.parse(p.expiresAt) > now));
  const proposals = board.proposals.filter(relevantProposal);
  const byProposal = new Map(proposals.map(p => [p.id, p]));
  const approvalItem = mine.find(item => item.kind === "approval" && byProposal.get(item.targetId)?.expectedVersion === card.version);
  const hold = proposals.find(p => proposalBlocks(p, now));
  const proposal = approvalItem ? byProposal.get(approvalItem.targetId) : hold;
  const occupied = !!hold || card.proposals.some(p => p.issueId === issueId && proposalBlocks(p, now));
  const pendingProposal = card.proposals.find(p => p.id === proposal?.id && relevantProposal(p));

  if (status === "paused") {
    title = "接管暂停";
    next = due("takeover", ownerUserId, "核对在途结果与恢复条件");
    const recovery = recoveryFor(card, user);
    if (can("resume") && recovery && !card.hasPendingConflict) actions.push(recoveryTarget(card, recovery));
  } else if (status === "assigned") {
    next = stale ? "输入行已变化，请先核对计划" : due("claim", executorUserId, "认领任务");
    if (!stale && !card.claimedAt && user === executorUserId && user === card.spec.executorUserId && can("claim")) {
      actions.push(journeyTarget(card, "claim"));
    }
  } else if (request && relevant(request)) {
    const [kind, label, verb] = requestStep(request);
    title = label;
    const actor = request.status === "pending" ? request.responderUserId : request.requesterUserId;
    next = due(kind, actor, verb, request.id);
    const allowed = summary.actions.length && card.actions.length && queued
      ? requestActionsFor(card, request, overdue) : [];
    if (kind === "transfer") {
      next += `，接收前仍由 ${name(executorUserId)} 执行`;
      const choice = allowed.includes("acceptTransfer") ? "acceptTransfer" : "declineTransfer";
      if (actor === user && allowed.includes(choice)) actions.push(journeyTarget(card, "transfer", request, choice));
    } else {
      const current = request.lineId && request.lineVersion &&
        card.spec.inputs.some(row => row.lineId === request.lineId && row.version === request.lineVersion) &&
        (!issue.quoteLines || lines.get(issueId)?.get(request.lineId)?.version === request.lineVersion);
      const action = kind === "help" ? "answer" : kind === "resume" ? "resumeHelp" : "verify";
      if (!current || overdue) next = "请负责人核对原行版本与交期";
      else if (actor === user && allowed.includes(action) && (kind === "help" || (request.answer && request.evidence))) {
        actions.push(journeyTarget(card, action, request));
      }
    }
  } else if (status === "waiting") {
    next = card.wait ? due("wait", card.wait.responsibleUserId, "核对依赖") + `，解除后由 ${name(executorUserId)} 恢复`
      : "等待依赖解除，具体事项以可见协作记录为准";
    if (card.wait && user === executorUserId && can("resumeWait")) actions.push(journeyTarget(card, "resumeWait"));
  } else if (status === "active") {
    title = returned ? "退回重做" : "执行中";
    next = due("execute", executorUserId, returned ? "修改成果或补充新证据后重新交付" : "准备成果和证据后提交验收");
    if (stale || !validReview) next = "请先核对输入版本与验收人，必要时申请修改计划";
    if (user === executorUserId && card.claimedAt && !card.wait && !card.pausedFrom && !requests.length) {
      if (can("submit") && !stale && validReview && !card.hasPendingConflict) {
        actions.push(journeyTarget(card, "submit"));
        if (!returned) {
          stage = 2;
          steps[2] = "待交付";
        }
      }
      if (can("ask") && !overdue && !card.requests.some(isOpenRequest) &&
        card.spec.inputs.some(row => !issue.quoteLines || lines.get(issueId)?.get(row.lineId)?.version === row.version) &&
        participantsFor(board, card).some(person => person.userId !== user)) actions.push(journeyTarget(card, "ask"));
    }
  } else if (status === "submitted") {
    next = due("review", reviewerUserId, stale || !validReview ? "核对退回事项" : "核对成果与证据，签收或退回");
    if (user === reviewerUserId && can("review") && card.delivery && !card.hasPendingConflict) {
      actions.push(journeyTarget(card, stale || !validReview ? "returnDelivery" : "review"));
    }
  } else if (status === "accepted") {
    const ready = canComplete(card, { issues: new Map([[issueId, issue]]), lines });
    next = ready ? due("complete", ownerUserId, "核对完成条件并申请授权") : "请先核对签收、上游阻断与询价关单状态";
    if (ready && !occupied && can("propose") && canRequest("complete", card, board)) {
      actions.push(journeyTarget(card, "complete"));
    }
  }

  if (card.hasPendingConflict) {
    if (request?.hasPendingConflict || status === "active" || status === "submitted") {
      next = "待指定复核人核对冲突，交付和验收暂停";
    } else notice = "有冲突待指定复核人核对，交付和验收暂停。";
  }
  if (user === ownerUserId && can("takeover") && ["assigned", "active", "waiting"].includes(status)) {
    actions.push(journeyTarget(card, "takeover"));
  }
  if (proposal && pendingProposal && proposal.kind === pendingProposal.kind && proposal.version === pendingProposal.version &&
    proposal.digest === pendingProposal.digest && proposal.status === pendingProposal.status &&
    proposal.blocksResubmission === pendingProposal.blocksResubmission &&
    proposal.expectedVersion === card.version && pendingProposal.expectedVersion === card.version) {
    let action: ReturnType<typeof proposalReview>["action"] = null;
    if (approvalItem) {
      const index = planIndex({ ...board, cards: [summary], issues: [issue] });
      const projected = proposalReview(proposal, index, card, user, now);
      const current = proposalReview(pendingProposal, index, card, user, now);
      if (projected.action && projected.action === current.action) {
        action = projected.action;
        actions.unshift(journeyTarget(card, action, proposal, proposal.digest));
      }
    }
    const verb = proposal.status === "superseded" ? "退回失效申请" :
      action === "returnProposal" ? "核对退回申请" : `审批「${operation[proposal.kind]}」`;
    const approval = proposal.approverUserId === user && !action
      ? "请刷新核对申请状态和办理权限" : due("approval", proposal.approverUserId, verb, proposal.id);
    if (status === "accepted" && occupied) next = approval;
    else notice += approval + "。";
  } else if (proposal || occupied) {
    const changed = "申请依据已变化，请刷新核对授权状态。";
    if (status === "accepted" && occupied) next = changed;
    else notice += changed;
  }
  const facts = mine.filter(item => item.kind === "fact");
  const shared = new Set(waiting.filter(item => item.kind === "fact").map(item => item.targetId));
  if (facts.length || shared.size) {
    const scope = factScope(board, card, now);
    if (can("reviewFact") && facts.length) {
      const byFact = new Map(card.facts.map(fact => [fact.id, fact]));
      for (const item of facts) {
        const fact = byFact.get(item.targetId);
        if (!fact) continue;
        const review = reviewFact(card, fact, scope);
        if (review && (review.canVerify || fact.canReturn)) {
          actions.unshift(journeyTarget(card, "fact", fact));
          break;
        }
      }
    }
    if (card.facts.some(fact => shared.has(fact.id) && fact.issueId === issueId && fact.authorUserId === user &&
      fact.status === "pending" && fact.audienceUserIds.includes(scope.reviewer))) {
      notice += `等待 ${name(scope.reviewer)} 核对你提请的事实。`;
    }
  }
  return { steps, stage, title, next, notice, actions, requestId: request?.id };
}
