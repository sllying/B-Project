import {
  COORDINATION_PROPOSAL_MAX_AGE_MS,
  coordinationReviewAllowed,
  coordinationSpecSchema,
  type CoordinationBinding,
  type CoordinationBoard,
  type CoordinationCardDetail,
  type CoordinationCommand,
  type CoordinationDelivery,
  type CoordinationInput,
  type CoordinationKind,
  type CoordinationProposal,
  type CoordinationSpec,
} from "@paperclipai/shared";
import { toDateTimeLocalValue } from "@/components/issue-properties/helpers";
import type { useBoardLabels } from "@/hooks/useCoordination";
import { formatMonitorAbsoluteFull } from "@/lib/issue-monitor";
import { activeBinding, agentLabels } from "./people-scope";

export type Proposal = Extract<CoordinationCommand, { action: "propose" }>;
export type ProposalResult = "sent" | "unconfirmed" | "unsent" | "sending";

// Only the callback paired with the original idempotency key can confirm a
// deferred write. A subsequent edit or re-added task is a different draft.
export function proposalReceipt(issueId: string, draft: Draft, scope: object) {
  const submitted = new WeakSet([draft, scope]);
  return {
    issueId,
    matches: (row: Draft, current: object) => submitted.has(current) && submitted.has(row),
  };
}

// Keep one in-flight request. Each task has its own receipt. A failed or
// invalid item leaves all remaining drafts available for explicit review.
export async function sendProposals(
  batch: Proposal[],
  valid: (command: Proposal) => boolean,
  run: (command: Proposal, onConfirmed: () => void) => Promise<boolean>,
  report: (results: Map<string, ProposalResult>) => void,
  recovery?: (command: Proposal) => () => void,
) {
  const results = new Map<string, ProposalResult>(batch.map(p => [p.issueId, "unsent"]));
  for (const command of batch) {
    if (!valid(command)) break;
    results.set(command.issueId, "sending");
    report(new Map(results));
    const recover = recovery?.(command);
    let finished = false;
    let received = false;
    const proceed = await run(command, () => {
      if (finished && !received) recover?.();
      received = true;
    }).catch(() => false);
    finished = true;
    // The receipt may precede a failed permission refresh. It settles this
    // row but never authorizes us to continue sending the remaining rows.
    results.set(command.issueId, proceed || received ? "sent" : "unconfirmed");
    if (!proceed) break;
  }
  report(results);
  return results;
}

export type PlanIssue = CoordinationBoard["issues"][number];
export type PlanNames = ReturnType<typeof useBoardLabels> & ReturnType<typeof planIndex>;

export const operation: Record<CoordinationKind, string> = {
  create: "创建责任卡", modify: "修改责任卡", complete: "完成责任卡", delete: "取消并归档",
};

export const risk: Record<CoordinationKind, string> = {
  create: "只为所列任务建立本次执行责任，锁定输入和消耗上限。新增卡须另行申请。不会重复创建任务或自动运行智能体。",
  modify: "授权后本卡将回到待认领，原交付与签收留在历史中。其他卡的授权保持不变。",
  complete: "仅结束本卡的执行责任。目标和其他任务继续保留，不代替询价签收或对外确认。",
  delete: "归档保留任务、历史和费用，已执行的操作不会撤销。已获完成授权且原任务已完成的卡仍满足下游依赖，未完成的卡归档后仍会阻断下游。",
};

export const conflictArchiveRisk = "作废归档会终止本卡流转。冲突按未解决状态保留在历史中，不会核实、签收、完成或结算。";

export function proposalExpiryError(expiresAt: string, start: number) {
  const duration = Date.parse(expiresAt) - start;
  if (!(duration > 0)) return "授权失效时间须晚于申请时间。";
  if (duration > COORDINATION_PROPOSAL_MAX_AGE_MS) return "授权有效期自申请发出起最多 7 天（168 小时）。";
  return null;
}

export function proposalBlocks(
  p: Pick<CoordinationProposal, "status" | "blocksResubmission" | "expiresAt">, now: number,
) {
  // Return permission belongs to the viewer. Occupancy belongs to the issue.
  return p.blocksResubmission && (p.status === "pending" || p.status === "superseded") && Date.parse(p.expiresAt) > now;
}

export function completionOwner(kind: CoordinationKind, spec: CoordinationSpec) {
  return kind === "complete" && spec.executorUserId === spec.reviewerUserId ? spec.ownerUserId : null;
}

type PlanCard = Pick<CoordinationCardDetail, "actions" | "status" | "spec" | "hasPendingConflict">;
type Viewer = Pick<CoordinationBoard, "roles" | "userId">;

export function canRequest(kind: CoordinationKind, card: PlanCard, viewer: Viewer) {
  if (kind === "create" || !card.actions.includes("propose") || card.status === "archived") return false;
  if (card.hasPendingConflict) return kind === "delete" && viewer.roles.includes("owner");
  if (card.status === "completed") return kind === "delete";
  const personal = completionOwner(kind, card.spec);
  return !personal || (viewer.userId === personal && viewer.roles.includes("owner"));
}

export function proposalMatches(
  command: Pick<Proposal, "kind" | "acknowledgeConflict" | "approverUserId">, card: PlanCard | undefined, viewer: Viewer,
) {
  if (!card) return command.kind === "create" && !command.acknowledgeConflict;
  const personal = completionOwner(command.kind, card.spec);
  return canRequest(command.kind, card, viewer) && (!personal || personal === command.approverUserId)
    && card.hasPendingConflict === (command.acknowledgeConflict === true);
}

// A return remains available even when a positive decision is no longer safe.
export function approvalError(
  p: Pick<CoordinationProposal, "kind" | "beforeSpec" | "approverUserId" | "proposerUserId" | "createdAt" | "expiresAt">
    & { impact: Pick<CoordinationProposal["impact"], "hasPendingConflict"> },
  hasPendingConflict?: boolean,
) {
  const frozen = p.impact.hasPendingConflict;
  if (hasPendingConflict !== undefined && hasPendingConflict !== frozen) return "待核冲突状态已变化。";
  if (frozen && p.kind !== "delete") return "有未解决冲突，仅可申请作废归档。";
  const personal = p.beforeSpec && completionOwner(p.kind, p.beforeSpec);
  if (personal && (personal !== p.approverUserId || personal !== p.proposerUserId)) return "个人卡须由本人发起并批准完成。";
  return proposalExpiryError(p.expiresAt, Date.parse(p.createdAt));
}

export function quoteNumber(lineNo: number) {
  return `R${String(lineNo).padStart(2, "0")}`;
}

export function planTime(value: string) {
  return formatMonitorAbsoluteFull(value, { locale: "zh-CN" });
}

export function planIndex(board: CoordinationBoard) {
  const members = new Set(board.members.map(member => member.userId));
  const agents = agentLabels(board.agents);
  const issues = new Map(board.issues.map(issue => [issue.id, issue]));
  const goals = new Map(board.goals.map(goal => [goal.id, goal.status]));
  const cards = new Map(board.cards.map(card => [card.issueId, card]));
  const bindings = new Map(board.bindings.map(binding => [binding.id, binding]));
  const lines = new Map<string, Map<string, NonNullable<PlanIssue["quoteLines"]>[number]>>();
  for (const issue of board.issues) {
    if (issue.quoteLines) lines.set(issue.id, new Map(issue.quoteLines.map(line => [line.id, line])));
  }
  return { members, agents, issues, goals, cards, bindings, lines };
}

export function goalAllows(status: string | undefined, kind: CoordinationKind) {
  return !!status && (kind === "delete" || kind === "complete" || status === "active" || status === "planned");
}

export function proposalRights(
  p: Pick<CoordinationProposal, "status" | "approverUserId" | "canDecide" | "canReturn" | "expiresAt">,
  userId: string, now: number,
) {
  const mine = p.approverUserId === userId && Date.parse(p.expiresAt) > now;
  return {
    approve: mine && p.status === "pending" && p.canDecide,
    sendBack: mine && (p.status === "pending" || p.status === "superseded") && p.canReturn,
  };
}

// Only positive authorization depends on the new scope. An old execution
// binding must not veto an authorized return, replacement or archival.
export function proposalReview(
  p: CoordinationProposal, names: ReturnType<typeof planIndex>, detail: CoordinationCardDetail | null,
  userId: string, now: number,
) {
  const { approve, sendBack } = proposalRights(p, userId, now);
  const selected = detail?.issueId === p.issueId ? detail : null;
  const current = names.cards.get(p.issueId);
  const issue = names.issues.get(p.issueId);
  const status = (p.status === "pending" || p.canReturn || p.blocksResubmission) && Date.parse(p.expiresAt) <= now
    ? "expired" as const : p.status;
  const checkDelivery = p.kind === "complete" && status === "pending";
  function invalidScope() {
    const problem = approvalError(p, selected?.hasPendingConflict);
    if (problem) return problem;
    if (!issue || !goalAllows(names.goals.get(p.goalId), p.kind)
      || (current ? current.version !== p.expectedVersion : p.kind !== "create")) return "目标、任务或卡版本已变化。";
    if (p.kind !== "create" && p.kind !== "modify") return null;
    if (!p.spec || Date.parse(p.spec.nextCheckinAt) <= now) return "执行范围或检查点已失效。";
    return scopeError(p.spec, issue, names, p.approverUserId, now);
  }
  const problem = approve && invalidScope();
  const canApprove = approve && !problem && !!(p.spec ?? p.beforeSpec) && !(checkDelivery && current?.managementOnly);
  const blocked = checkDelivery && (!selected || !canComplete(selected, names) || selected.version !== p.expectedVersion
    || p.impact.quoteFinalized === false || p.impact.inFlight);
  const canAccept = canApprove && !blocked;
  return {
    status, current, selected, mine: approve || sendBack, checkDelivery, problem, canApprove, blocked, canAccept, sendBack,
    action: canAccept ? "approval" as const : sendBack ? "returnProposal" as const : null,
  };
}

export const personalReviewRule = "本人复核仅限公司所有者亲自批准的个人卡。负责人、执行人、验收人和唯一接收人须为该所有者，且不能指定智能体、主岗或备岗。";

export function reviewError(spec: CoordinationSpec, approverUserId: string, backupUserId: string | null) {
  if (coordinationReviewAllowed(spec, approverUserId, backupUserId)) return null;
  if (spec.executorUserId === spec.reviewerUserId) return personalReviewRule;
  return "团队卡的验收人不能兼任备岗，请核对备岗授权或改选验收人。";
}

// The actual assignee can change after approval. Recheck both the approved
// executor and the current executor before showing a positive review action.
export function validReviewActors(
  card: Pick<CoordinationCardDetail, "executorUserId" | "reviewerUserId" | "spec">,
) {
  const { spec, executorUserId, reviewerUserId } = card;
  if (reviewerUserId !== spec.reviewerUserId) return false;
  if (spec.executorUserId !== reviewerUserId) return executorUserId !== reviewerUserId;
  return executorUserId === reviewerUserId && coordinationReviewAllowed(spec, reviewerUserId, null);
}

export function outdatedInputs(spec: CoordinationSpec, issueId: string, index: Pick<PlanNames, "lines">) {
  const lines = index.lines.get(issueId);
  return lines ? spec.inputs.filter(row => lines.get(row.lineId)?.version !== row.version) : [];
}

type Receipt = Pick<CoordinationCardDetail, "status" | "delivery" | "decision" | "reviewerUserId">;

export function signed(detail: Receipt) {
  return !!detail.delivery && detail.decision?.decision === "accept"
    && detail.decision.reviewerUserId === detail.reviewerUserId && ["accepted", "completed", "archived"].includes(detail.status);
}

export function canComplete(
  card: Receipt & Pick<CoordinationCardDetail,
    "blockers" | "wait" | "pausedFrom" | "spec" | "issueId" | "managementOnly" | "executorUserId" | "hasPendingConflict">,
  names: Pick<PlanNames, "issues" | "lines">,
) {
  const task = names.issues.get(card.issueId);
  return !card.managementOnly && !card.hasPendingConflict && card.status === "accepted" && validReviewActors(card)
    && signed(card) && !card.blockers.length && !card.wait && !card.pausedFrom
    && !!task && (!task.quoteLines || task.quoteFinalized === true) && !outdatedInputs(card.spec, card.issueId, names).length;
}

type Spend = Pick<CoordinationCardDetail, "spentBaselineCents" | "delivery" | "managementOnly">;

export function spentFloor(card: Spend) {
  return card.managementOnly ? card.spentBaselineCents : Math.max(card.spentBaselineCents, card.delivery?.spentCents ?? 0);
}

function evidenceKey(ref: CoordinationDelivery["evidence"][number]) {
  return JSON.stringify([ref.source, ref.version].map(value => value.normalize("NFKC").replace(/[\p{Cf}\s]/gu, "").toLowerCase()));
}

export function deliveryError(
  card: Spend & Pick<CoordinationCardDetail, "spec" | "decision">,
  delivery: CoordinationDelivery,
) {
  if (card.managementOnly) return "执行岗位已失效，请重新核对执行权限。";
  if (!delivery.result.trim()) return "请填写交付成果与位置。";
  if (!delivery.evidence.length || delivery.evidence.some(ref => !ref.source.trim() || !ref.version.trim())) {
    return "请补全每项交付证据的来源和版本。";
  }
  if (!Number.isSafeInteger(delivery.spentCents)) return "请填写累计消耗，最多两位小数。";
  if (delivery.spentCents < spentFloor(card)) return "累计消耗不能低于承接金额或本次已申报的消耗。";
  if (delivery.spentCents > card.spec.budgetCents) return "累计消耗超过本卡上限，请先申请修改。";
  const keys = delivery.evidence.map(evidenceKey);
  if (new Set(keys).size !== keys.length) return "请移除重复证据。";
  // Only compare the visible return in this scope, never search prior assignees' history.
  if (card.decision?.decision === "return" && card.delivery?.result === delivery.result) {
    const previous = new Set(card.delivery.evidence.map(evidenceKey));
    if (keys.every(key => previous.has(key))) return "退回后请更新交付成果，或补充新证据及版本后再提交。";
  }
  return null;
}

// Keep decimal input as text until validation. Never round a cap up.
export function cents(value: string) {
  const match = /^(\d{1,11})(?:\.(\d{1,2}))?$/.exec(value.trim());
  return match ? Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0")) : NaN;
}

export type Draft = Omit<CoordinationSpec, "budgetCents" | "inputs"> & {
  budget: string;
  inputs: Array<Omit<CoordinationInput, "version"> & { version: string }>;
};

export function emptyLine() {
  return { lineId: "", version: "", evidence: { source: "", version: "" } };
}

export function draftFor(userId: string, spec?: CoordinationSpec): Draft {
  if (!spec) return {
    ownerUserId: userId, executorUserId: userId, reviewerUserId: "", audienceUserIds: [],
    bindingId: null, backupBindingId: null, agentId: null,
    inputs: [emptyLine()], output: "", acceptance: "", nextCheckinAt: "", finalDeadlineAt: "", budget: "",
  };
  const { budgetCents, ...rest } = spec;
  return {
    ...rest, budget: (budgetCents / 100).toFixed(2),
    inputs: spec.inputs.map(line => ({ ...line, version: String(line.version) })),
    nextCheckinAt: toDateTimeLocalValue(spec.nextCheckinAt),
    finalDeadlineAt: toDateTimeLocalValue(spec.finalDeadlineAt),
  };
}

export function asTimestamp(local: string, original?: string) {
  // The native minute picker must not round an unchanged deadline or checkpoint.
  if (original && local === toDateTimeLocalValue(original)) return original;
  const time = Date.parse(local);
  return Number.isFinite(time) ? new Date(time).toISOString() : "";
}

export function readSpec(draft: Draft, before?: CoordinationSpec): CoordinationSpec | string {
  const { inputs, budget, ...fields } = draft;
  const budgetCents = cents(budget);
  if (!draft.reviewerUserId) return "请选择验收人。";
  if (!(budgetCents >= 0 && budgetCents <= 1_000_000_000_000)) return "请填写有效的美元上限，最多两位小数。";
  if (!draft.audienceUserIds.length) return "请选择至少一位成果接收人。";
  if (!inputs.length) return "请添加至少一行输入依据。";
  const ids = new Set<string>();
  const prior = new Map(before?.inputs.map(line => [line.lineId, line]));
  for (const [i, line] of inputs.entries()) {
    const id = line.lineId.trim();
    if (!id || !/^\d+$/.test(line.version) || !(Number(line.version) > 0 && Number(line.version) <= 2147483647)
      || !line.evidence.source.trim() || !line.evidence.version.trim()) return `请补全第 ${i + 1} 行编号、正整数版本和证据。`;
    if (ids.has(id)) return `第 ${i + 1} 行编号重复，请核对输入清单。`;
    const old = prior.get(id);
    if (old && (old.version > Number(line.version) || (old.version === Number(line.version)
      && (old.evidence.source !== line.evidence.source.trim() || old.evidence.version !== line.evidence.version.trim())))) {
      return `第 ${i + 1} 行的依据已变更或版本过旧，请核对并更新对应行版本。`;
    }
    ids.add(id);
  }
  const nextCheckinAt = asTimestamp(draft.nextCheckinAt, before?.nextCheckinAt);
  const finalDeadlineAt = asTimestamp(draft.finalDeadlineAt, before?.finalDeadlineAt);
  if (!nextCheckinAt || !finalDeadlineAt || Date.parse(nextCheckinAt) > Date.parse(finalDeadlineAt)) {
    return "请填写检查点与交期，检查点不能晚于交期。";
  }
  const candidate = {
    ...fields, nextCheckinAt, finalDeadlineAt, budgetCents,
    inputs: inputs.map(row => ({ ...row, version: Number(row.version) })),
  };
  if (candidate.reviewerUserId === candidate.executorUserId
    && !coordinationReviewAllowed(candidate, candidate.executorUserId, null)) return personalReviewRule;
  const result = coordinationSpecSchema.safeParse(candidate);
  return result.success ? result.data : "请补全人员、交付成果、验收标准和输入依据。";
}

export function available(binding: CoordinationBinding, issueId: string, now = Date.now()) {
  return activeBinding(binding, now)
    && (!binding.issueId || binding.issueId === issueId);
}

export function scopeError(
  spec: CoordinationSpec, issue: PlanIssue, index: ReturnType<typeof planIndex>, approverUserId: string, now = Date.now(),
) {
  const users = [spec.ownerUserId, spec.executorUserId, spec.reviewerUserId, ...spec.audienceUserIds];
  if (users.some(id => !index.members.has(id))) return "人员已变化，请重新选择参与人和受众。";
  const main = spec.bindingId && index.bindings.get(spec.bindingId);
  const backup = spec.backupBindingId && index.bindings.get(spec.backupBindingId);
  if (spec.agentId && !index.agents.has(spec.agentId)) return "智能体已不可用，请重新选择主岗或改用人工。";
  if (spec.bindingId && (!main || !available(main, issue.id, now) || main.userId !== spec.executorUserId
    || main.agentId !== spec.agentId || !["primary", "use"].includes(main.role))) return "主岗已不适用，请重新选择。";
  if (spec.backupBindingId && (!backup || !available(backup, issue.id, now) || backup.userId === spec.executorUserId
    || backup.role !== "backup" || backup.agentId !== spec.agentId
    || (main && main.position !== backup.position))) return "备岗已不适用，请重新选择。";
  const invalidReview = reviewError(spec, approverUserId, backup ? backup.userId : null);
  if (invalidReview) return invalidReview;
  if (outdatedInputs(spec, issue.id, index).length) return "询价行已变化，请重新选择行号并核对版本与证据。";
  return null;
}
