import type { ExecutionBoard } from "@paperclipai/shared";

type Seat = ExecutionBoard["seatOptions"][number];
type Holder = Pick<Seat, "id" | "name">;

// Only facts the viewing owner could open may contribute. Absence of visible
// work never proves that an account is safe to remove. A binding can add a
// handoff warning but cannot add a billable identity.
export function seatHandoffs() {
  const members = new Set<string>();
  const agents = new Set<string>();
  function track(agentId: string | null, ...userIds: (string | null | undefined)[]) {
    if (agentId) agents.add(agentId);
    for (const id of userIds) if (id) members.add(id);
  }
  function project(kind: Seat["kind"], rows: Holder[]): Seat[] {
    const pending = kind === "agent" ? agents : members;
    const distinct = new Map(rows.map(({ id, name }) => [id, name]));
    return [...distinct].map(([id, name]) => ({ kind, id, name, handoff: pending.has(id) ? "pending" : "unknown" }));
  }
  return { track, project };
}
