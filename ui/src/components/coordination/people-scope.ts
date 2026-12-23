import type { CoordinationBinding, CoordinationBindingRole, CoordinationBoard, CoordinationNote } from "@paperclipai/shared";

export const bindingRoleLabel: Record<CoordinationBindingRole, string> = {
  primary: "主岗", backup: "备岗", owner: "岗位负责人", supervisor: "部门负责人",
  manage: "管理", use: "使用", assist: "协助",
};

export function activeBinding(binding: CoordinationBinding, now: number) {
  return !binding.revokedAt && Date.parse(binding.expiresAt) > now;
}

// These issue titles are a binding picker only. They never confer plan access.
export function bindingIssueLabels({ canBind, bindingIssues }: Pick<CoordinationBoard, "canBind" | "bindingIssues">) {
  const labels = new Map<string, string>();
  if (canBind) {
    for (const { id, identifier, title } of bindingIssues) {
      labels.set(id, [identifier, title].filter(Boolean).join(" · ") || "未命名任务");
    }
  }
  return labels;
}

export function peopleCards(cards: CoordinationBoard["cards"]) {
  return cards.filter(card => !card.managementOnly);
}

export function personalBindings(bindings: CoordinationBinding[], userId: string, now: number) {
  return bindings.filter((binding): binding is CoordinationBinding & { agentId: string } =>
    binding.userId === userId && !!binding.agentId
    && (binding.role === "primary" || binding.role === "use") && activeBinding(binding, now));
}

export function agentLabels(agents: CoordinationBoard["agents"]) {
  const names = new Map(agents.map(agent => [agent.id, agent.name.trim() || "未命名智能体"]));
  const counts = new Map<string, number>();
  for (const name of names.values()) counts.set(name, (counts.get(name) ?? 0) + 1);
  for (const [id, name] of names) {
    if (counts.get(name) !== 1) names.set(id, `${name} · ${id.slice(-8)}`);
  }
  return names;
}

// A conversation id alone cannot select a thread. Another binding for the same
// agent may have a different task scope, including a re-grant after revocation.
export function privateThreads(notes: CoordinationNote[], binding: CoordinationBinding | null) {
  const groups = new Map<string, CoordinationNote[]>();
  for (const note of notes) {
    if (note.agentId !== (binding?.agentId ?? null) || note.bindingId !== (binding?.id ?? null)) continue;
    const thread = groups.get(note.conversationId);
    if (thread) thread.push(note);
    else groups.set(note.conversationId, [note]);
  }
  return groups;
}

export function shareTargets(cards: CoordinationBoard["cards"], binding: CoordinationBinding | null) {
  return cards.filter(card => !card.managementOnly && card.actions.includes("proposeFact")
    && (!binding?.issueId || card.issueId === binding.issueId));
}

export function validUntil(value: string) {
  const time = Date.parse(value);
  return Number.isFinite(time) && time > Date.now() ? new Date(time).toISOString() : null;
}
