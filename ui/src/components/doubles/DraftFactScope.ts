import type {
  CoordinationBoard, CoordinationCard, CoordinationCardDetail, CoordinationCommand, CoordinationNote,
} from "@paperclipai/shared";
import { factScope, proposeFact } from "@/components/coordination/people-facts";
import { shareTargets } from "@/components/coordination/people-scope";
import type { useCoordinationBoard, useCoordinationRequest } from "@/hooks/useCoordination";
import { sameGrant, type DoubleBinding } from "./access";

type Session = ReturnType<typeof useCoordinationBoard>;
export type Proposal = Extract<CoordinationCommand, { action: "proposeFact" }>;
export type FactWorkspace = {
  board: CoordinationBoard;
  grant: DoubleBinding | undefined;
  scope: symbol | undefined;
  session: Session;
  request: ReturnType<typeof useCoordinationRequest>;
  suspended: boolean;
};

// Keep only the identity of the confirmed selection. The request queue owns
// the sole retry payload, and the original note stays in the private reader.
export type FactOrigin = {
  scope: symbol;
  noteId: string;
  conversationId: string;
  version: number;
  cardId: string;
  issueId: string;
};

export function draftFactTargets(board: CoordinationBoard, grant: DoubleBinding) {
  const issues = new Set(board.issues.filter(issue => issue.quoteLines === null || issue.quoteLines.length)
    .map(issue => issue.id));
  const members = new Set(board.members.map(member => member.userId));
  return shareTargets(board.cards, grant).filter(card => {
    const reviewer = board.userId === card.reviewerUserId ? card.ownerUserId : card.reviewerUserId;
    return issues.has(card.issueId) && reviewer !== board.userId && members.has(reviewer)
      && card.status !== "completed" && card.status !== "archived";
  });
}

export function currentDetail(card: CoordinationCard | undefined, detail: CoordinationCardDetail | null) {
  return card && detail && !detail.managementOnly && detail.id === card.id && detail.issueId === card.issueId
    && detail.version === card.version && detail.ownerUserId === card.ownerUserId
    && detail.reviewerUserId === card.reviewerUserId && detail.executorUserId === card.executorUserId
    && detail.status === card.status && detail.actions.includes("proposeFact")
    && (detail.accessExpiresAt === null || Date.parse(detail.accessExpiresAt) > Date.now()) ? detail : null;
}

// The private query cache can already have a denial or a newer projection
// while the observer still shows the previous render. Check it at each click.
export function currentProposal(
  { session, board, grant, scope, suspended }: FactWorkspace, origin: FactOrigin, input: Proposal,
) {
  if (suspended || !grant || scope !== origin.scope || origin.noteId !== input.noteId
    || origin.conversationId !== input.conversationId || origin.issueId !== input.issueId) return false;
  function read<T>(key: readonly unknown[]) {
    const state = session.client.getQueryState<T>(key);
    return state?.status === "success" && !state.isInvalidated && state.fetchStatus === "idle" ? state.data : undefined;
  }
  const latest = read<CoordinationBoard>(["board"]);
  if (!latest || !sameGrant(board, grant, latest, Date.now())) return false;
  const note = read<CoordinationNote[]>(["notes", board.viewerRevision, true])?.find(item =>
    item.id === input.noteId && item.conversationId === input.conversationId && item.version === origin.version
    && item.bindingId === grant.id && item.agentId === grant.agentId);
  const card = draftFactTargets(latest, grant).find(item => item.id === origin.cardId && item.issueId === input.issueId);
  const detail = currentDetail(card, read<CoordinationCardDetail>(["card", board.viewerRevision, input.issueId]) ?? null);
  return !!note && !!detail && typeof proposeFact(note, detail, factScope(latest, detail), input) !== "string";
}
