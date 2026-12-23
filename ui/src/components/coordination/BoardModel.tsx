import type { CoordinationBoard, CoordinationCard, CoordinationItem } from "@paperclipai/shared";

export type BoardTab = "overview" | "plans" | "assistance" | "people";

export const nextStep: Record<CoordinationItem["kind"], [string, string, BoardTab]> = {
  approval: ["核对计划并决定", "等待授权决定", "plans"],
  review: ["验收交付", "等待验收", "plans"],
  fact: ["核对待核事实", "等待事实核对", "people"],
  complete: ["核对完成条件", "等待完成授权", "plans"],
  claim: ["认领任务", "等待认领", "assistance"],
  transfer: ["核对转交申请", "等待对方接收", "assistance"],
  help: ["答复求助", "等待补充资料", "assistance"],
  verify: ["核实答复", "等待核实答复", "assistance"],
  resume: ["恢复办理", "等待恢复", "assistance"],
  wait: ["检查等待条件", "等待依赖解除", "assistance"],
  followUp: ["复查进度", "等待复查", "assistance"],
  takeover: ["核对接管情况", "等待接管处理", "assistance"],
  execute: ["办理并提交成果", "等待执行", "plans"],
};

const decisions = new Set<CoordinationItem["kind"]>(["approval", "review", "transfer", "fact", "complete"]);

export function openCard(card: CoordinationCard) {
  return card.status !== "archived" && card.status !== "completed";
}

export function risk(card: CoordinationCard, now: number) {
  if (!openCard(card)) return null;
  if (Date.parse(card.finalDeadlineAt) <= now) return "已逾期";
  if (Date.parse(card.nextCheckinAt) <= now) return "已到复查时间";
  if (Date.parse(card.finalDeadlineAt) - now <= 86400000) return "24 小时内到期";
  if (card.status === "assigned") return "尚未认领";
  if (card.status === "waiting") return "有依赖";
  if (card.status === "paused") return "接管中";
  return null;
}

// Partition the server's personal queue only. A task assignment or a
// supervisor badge never creates a decision on the client's authority.
export function orderQueue(items: CoordinationItem[]) {
  const first: CoordinationItem[] = [];
  const rest: CoordinationItem[] = [];
  for (const item of items) (decisions.has(item.kind) ? first : rest).push(item);
  return first.concat(rest);
}

export function boardSummary(cards: CoordinationCard[], now: number) {
  const workload = new Map<string, number>();
  const goals = new Map<string, number>();
  const risks: CoordinationCard[] = [];
  let active = 0;
  for (const card of cards) {
    if (!openCard(card)) continue;
    active++;
    goals.set(card.goalId, (goals.get(card.goalId) ?? 0) + 1);
    workload.set(card.executorUserId, (workload.get(card.executorUserId) ?? 0) + 1);
    if (risk(card, now)) risks.push(card);
  }
  return { workload, goals, risks, active };
}

export function nextBoardChange(
  board: Pick<CoordinationBoard, "cards" | "todo" | "waiting"> & {
    bindings: Pick<CoordinationBoard["bindings"][number], "revokedAt" | "expiresAt">[];
    proposals: Pick<CoordinationBoard["proposals"][number], "status" | "canReturn" | "expiresAt">[];
  }, now: number,
) {
  let next = Infinity;
  const consider = (value: string | null) => {
    if (!value) return;
    const time = Date.parse(value);
    if (time > now && time < next) next = time;
  };
  for (const binding of board.bindings) if (!binding.revokedAt) consider(binding.expiresAt);
  for (const proposal of board.proposals) {
    if (proposal.status === "pending" || proposal.canReturn) consider(proposal.expiresAt);
  }
  for (const card of board.cards) {
    if (!openCard(card)) continue;
    consider(card.nextCheckinAt);
    consider(card.finalDeadlineAt);
  }
  for (const item of board.todo) consider(item.dueAt);
  for (const item of board.waiting) consider(item.dueAt);
  return next;
}

export function memberLabels(members: CoordinationBoard["members"]) {
  const counts = new Map<string, number>();
  const labels = new Map<string, string>();
  for (const member of members) {
    const name = member.name.trim() || "未命名成员";
    counts.set(name, (counts.get(name) ?? 0) + 1);
    labels.set(member.userId, name);
  }
  const short = new Map<string, number>();
  for (const [id, name] of labels) {
    if (counts.get(name) === 1) continue;
    const label = `${name} · ${id.slice(-6)}`;
    labels.set(id, label);
    short.set(label, (short.get(label) ?? 0) + 1);
  }
  // Fall back to the full id only when even the suffix is ambiguous.
  for (const [id, name] of labels) if ((short.get(name) ?? 0) > 1) labels.set(id, `${name} · ${id}`);
  return labels;
}
