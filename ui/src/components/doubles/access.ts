import type { CoordinationBinding, CoordinationBoard, CoordinationCommand, CoordinationNote } from "@paperclipai/shared";
import { activeBinding, privateThreads } from "../coordination/people-scope";

export type DoubleBinding = CoordinationBinding & {
  agentId: string;
  double: NonNullable<CoordinationBinding["double"]>;
};

// Dedicated agents are deliberately absent from the ordinary board.agents
// picker. Only the server-projected double on a live binding grants access.
export function activeDoubles(board: CoordinationBoard, now: number): DoubleBinding[] {
  if (board.accessExpiresAt !== null && !(Date.parse(board.accessExpiresAt) > now)) return [];
  return board.bindings.filter((binding): binding is DoubleBinding =>
    !!binding.double && !!binding.agentId
    && binding.role === "primary" && binding.issueId === null && activeBinding(binding, now)
    && (board.canBind || binding.userId === board.userId));
}

export function personalDoubles(board: CoordinationBoard, doubles: DoubleBinding[]) {
  return board.roles.includes("employee") ? doubles.filter(item => item.userId === board.userId) : [];
}

export function sameGrant(board: CoordinationBoard, grant: DoubleBinding, latest: CoordinationBoard, now: number) {
  if (grant.role !== "primary" || grant.issueId !== null || !activeBinding(grant, now)
    || grant.userId !== board.userId || latest.companyId !== board.companyId || latest.userId !== board.userId
    || latest.viewerRevision !== board.viewerRevision || latest.canBind !== board.canBind
    || latest.roles.length !== board.roles.length || board.roles.some(role => !latest.roles.includes(role))
    || latest.accessExpiresAt !== board.accessExpiresAt) return false;
  return personalDoubles(latest, activeDoubles(latest, now)).some(item =>
    item.id === grant.id && item.version === grant.version && item.agentId === grant.agentId
    && item.position === grant.position && item.expiresAt === grant.expiresAt
    && item.double.name === grant.double.name && item.double.instructions === grant.double.instructions);
}

export function doubleHistory(notes: CoordinationNote[], grant: DoubleBinding) {
  return notes.filter(note => note.bindingId === grant.id && note.agentId === grant.agentId);
}

export type DraftThread = {
  latest: CoordinationNote;
  count: number;
  matches: { note: CoordinationNote; version: number }[];
};

// Preserve the server's order, including ties that the browser's timestamps
// cannot distinguish. A search hit in an old version must never become head.
export function draftHistory(notes: CoordinationNote[], grant: DoubleBinding, search: string) {
  const query = search.trim().toLowerCase();
  const history: DraftThread[] = [];
  for (const versions of privateThreads(notes, grant).values()) {
    const matches: DraftThread["matches"] = [];
    for (const [index, note] of versions.entries()) {
      if (!query || note.content.toLowerCase().includes(query)) matches.push({ note, version: versions.length - index });
    }
    if (!matches.length) continue;
    const latest = versions[0];
    if (matches[0].note !== latest) matches.unshift({ note: latest, version: versions.length });
    history.push({ latest, count: versions.length, matches });
  }
  return history;
}

export function draftNote(grant: DoubleBinding, conversationId: string, text: string, previousNoteId: string | null = null) {
  const content = text.trim();
  if (!content || content.length > 4000 || content.includes("\0")) return null;
  return {
    action: "addNote", expectedVersion: 0, agentId: grant.agentId, bindingId: grant.id,
    conversationId, previousNoteId, content, remindAt: null,
  } satisfies CoordinationCommand;
}
