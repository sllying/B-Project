import type { CoordinationBoard, CoordinationCard, CoordinationCardDetail } from "@paperclipai/shared";
import type { useCoordinationBoard } from "@/hooks/useCoordination";

type Issue = CoordinationBoard["issues"][number];
type Line = NonNullable<Issue["quoteLines"]>[number];
export type BriefTarget = {
  revision: string;
  card: CoordinationCard;
  issue: Issue;
  until: number;
};
export type BriefSource = {
  revision: string;
  rows: Pick<Line, "lineNo" | "version">[];
};

function uniqueIndex<T>(items: T[], key: (item: T) => string) {
  const index = new Map<string, T | null>();
  for (const item of items) {
    const id = key(item);
    index.set(id, index.has(id) ? null : item);
  }
  return index;
}

// A personal execute item can survive a checkout or conflict. plan-read
// withholds submit on conflict and ask when the underlying task is done.
function executable(card: CoordinationCard) {
  return !card.managementOnly && card.status === "active" && !!card.claimedAt
    && card.actions.includes("submit") && card.actions.includes("ask");
}

export function taskBriefTargets(board: CoordinationBoard, now: number): BriefTarget[] {
  const access = board.accessExpiresAt === null ? Infinity : Date.parse(board.accessExpiresAt);
  if (!(access > now) || !board.roles.includes("employee")) return [];
  const cards = uniqueIndex(board.cards, card => card.issueId);
  const issues = uniqueIndex(board.issues, issue => issue.id);
  const work = uniqueIndex(board.todo.filter(item => item.kind === "execute"), item => item.issueId);
  const targets: BriefTarget[] = [];
  for (const [issueId, card] of cards) {
    const item = work.get(issueId);
    const issue = issues.get(issueId);
    if (!card || !executable(card) || card.executorUserId !== board.userId || !item || item.targetId !== card.id
      || !issue?.quoteLines?.length || issue.quoteFinalized !== false || (issue.goalId && issue.goalId !== card.goalId)) continue;
    const until = Math.min(access, Date.parse(card.finalDeadlineAt), Date.parse(card.nextCheckinAt),
      item.dueAt === null ? Infinity : Date.parse(item.dueAt));
    if (!(until > now)) continue;
    const revision = JSON.stringify([board.companyId, board.userId, board.viewerRevision, board.roles,
      board.accessExpiresAt, issueId, card.id, card.version, card.goalId, card.ownerUserId, card.reviewerUserId,
      card.claimedAt, card.nextCheckinAt, card.finalDeadlineAt, until]);
    targets.push({ revision, card, issue, until });
  }
  return targets;
}

export function taskBriefSource(target: BriefTarget, detail: CoordinationCardDetail | null, now: number): BriefSource | null {
  const { card, issue } = target;
  if (!detail || !executable(detail) || detail.hasPendingConflict || detail.wait || detail.pausedFrom
    || detail.id !== card.id || detail.issueId !== card.issueId || detail.goalId !== card.goalId
    || detail.version !== card.version || detail.executorUserId !== card.executorUserId
    || detail.ownerUserId !== card.ownerUserId || detail.reviewerUserId !== card.reviewerUserId
    || detail.claimedAt !== card.claimedAt || detail.nextCheckinAt !== card.nextCheckinAt
    || detail.finalDeadlineAt !== card.finalDeadlineAt || !(target.until > now)
    || (detail.accessExpiresAt !== null && !(Date.parse(detail.accessExpiresAt) > now))) return null;

  // The current executor can differ from the approved one after a handoff.
  // Only the authorized card detail defines its inputs, never proposal history.
  const allowed = uniqueIndex(detail.spec.inputs, input => input.lineId);
  const ids = new Set<string>();
  const numbers = new Set<number>();
  const rows: Line[] = [];
  for (const { id, lineNo, version } of issue.quoteLines ?? []) {
    if (ids.has(id) || numbers.has(lineNo)) return null;
    ids.add(id);
    numbers.add(lineNo);
    if (allowed.get(id)?.version === version && Number.isSafeInteger(lineNo) && lineNo > 0
      && Number.isSafeInteger(version) && version > 0) rows.push({ id, lineNo, version });
  }
  if (!rows.length) return null;
  return {
    revision: JSON.stringify([target.revision, detail.accessExpiresAt, rows]),
    rows: rows.map(({ lineNo, version }) => ({ lineNo, version })),
  };
}

// A cache update may precede the observer render. Recheck both snapshots
// synchronously before inserting the exact preview, without another request.
export function currentBriefSource(
  session: ReturnType<typeof useCoordinationBoard>, target: BriefTarget, source: BriefSource,
) {
  function read<T>(key: readonly string[]) {
    const state = session.client.getQueryState<T>(key);
    return state?.status === "success" && !state.isInvalidated && state.fetchStatus === "idle" ? state.data : undefined;
  }
  const board = read<CoordinationBoard>(["board"]);
  if (!board || session.suspended || session.checking || session.fetching || session.error) return false;
  const now = Date.now();
  const current = taskBriefTargets(board, now).find(row => row.revision === target.revision);
  if (!current) return false;
  const detail = read<CoordinationCardDetail>(["card", board.viewerRevision, current.issue.id]);
  return taskBriefSource(current, detail ?? null, now)?.revision === source.revision;
}
