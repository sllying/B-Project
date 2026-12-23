import {
  parseAssistantArtifact,
  type AssistantHandoffBoard, type AssistantHandoffCommand, type AssistantHandoffItem, type AssistantSelection,
  type CoordinationBoard, type CoordinationCard, type CoordinationCardDetail,
} from "@paperclipai/shared";
import type { HandoffRequest } from "@/api/assistantHandoffs";
import { uncertainWrite } from "@/components/coordination/BoardAttempts";
import { expired } from "@/components/execution/ExecutionRequests";

export type Card = Pick<CoordinationCard, "id" | "issueId" | "version" | "managementOnly" | "executorUserId"
  | "claimedAt" | "status" | "actions" | "finalDeadlineAt">;
export type Detail = Card & Pick<CoordinationCardDetail, "accessExpiresAt" | "wait" | "pausedFrom" | "hasPendingConflict">;
export type Viewer = Pick<CoordinationBoard, "companyId" | "userId" | "viewerRevision" | "roles" | "accessExpiresAt">
  & { cards: Card[] };

export interface Attempt extends HandoffRequest {
  until: number;
  // Stopping a wait never establishes the outcome of the original request.
  stopped?: boolean;
  // The receipt requires the exact original bytes, even after a competing import.
  fileDigest?: string;
  // Only an acknowledged issue may keep its key for a later download.
  issued?: { id: string; delegationId: string; packageDigest: string; receiptId: string };
}

export const actionLabels = {
  issue: "签发任务包", import: "导入候选", confirm: "核实候选", reject: "退回候选", revoke: "撤回任务包",
} satisfies Record<AssistantHandoffCommand["action"], string>;

export { loginState } from "@/components/coordination/receiptLogin";

// Strip the text before enqueueing, including while the POST is in flight.
// Keep the queued reference stable for receipt settlement and manual stops.
export function withoutImportText(item: Attempt): Attempt {
  const { input } = item;
  return input.action === "import" && input.raw ? { ...item, input: { ...input, raw: "" } } : item;
}

export function executor(viewer: Viewer, card: Card) {
  return viewer.roles.includes("employee") && !expired(viewer.accessExpiresAt)
    && !card.managementOnly && card.executorUserId === viewer.userId && card.status === "active"
    && !!card.claimedAt && card.actions.includes("submit") && !expired(card.finalDeadlineAt);
}

export function eligible(viewer: Viewer, detail: Detail | null): detail is Detail {
  return !!detail && executor(viewer, detail) && !detail.wait && !detail.pausedFrom && !detail.hasPendingConflict
    && !expired(detail.accessExpiresAt) && viewer.cards.some(c => c.issueId === detail.issueId && c.id === detail.id
      && c.version === detail.version && executor(viewer, c));
}

export function sameSelection(a: AssistantSelection, b: AssistantSelection) {
  return a.template === b.template && a.checks.length === b.checks.length
    && a.checks.every(check => b.checks.includes(check));
}

export function duplicate(board: AssistantHandoffBoard, issueId: string, selection: AssistantSelection) {
  return board.handoffs.some(item => item.mine && item.issueId === issueId && item.selection
    && (item.status === "pending" || item.status === "imported") && !expired(item.expiresAt)
    && sameSelection(item.selection, selection));
}

export function mayRevoke(board: AssistantHandoffBoard, item: AssistantHandoffItem) {
  return (item.mine || board.canManage) && item.status !== "revoked" && item.status !== "rejected";
}

export function accessible(board: AssistantHandoffBoard, item: AssistantHandoffItem, card: Detail | null) {
  return board.enabled && !expired(board.accessExpiresAt) && item.mine && !!card
    && item.issueId === card.issueId && item.cardVersion === card.version && !expired(item.expiresAt)
    && !!item.delegationId && !!item.packageDigest && !!item.selection;
}

export function allows(board: AssistantHandoffBoard, card: Detail | null, input: AssistantHandoffCommand) {
  if (expired(board.accessExpiresAt)) return false;
  if (input.action === "issue") return board.enabled && !!card && input.issueId === card.issueId
    && input.expectedVersion === card.version && !duplicate(board, card.issueId, input.selection);
  const item = board.handoffs.find(row => row.id === input.handoffId && row.version === input.handoffVersion);
  if (!item) return false;
  if (input.action === "revoke") return mayRevoke(board, item);
  if (!accessible(board, item, card) || item.issueId !== input.issueId || item.cardVersion !== input.expectedVersion) return false;
  if (input.action === "import") {
    const candidate = parseAssistantArtifact(input.raw);
    return item.status === "pending" && !!candidate && candidate.delegationId === item.delegationId
      && candidate.packageDigest === item.packageDigest;
  }
  return item.status === "imported" && item.artifactDigest === input.artifactDigest;
}

export function isWaiting(attempt: Attempt) {
  return !attempt.issued && (attempt.input.action === "issue" || !attempt.stopped);
}

// Admission and receipt projection are separate transactions. A failed
// projection can follow a successful write, even on a 404 or 412.
export function attemptFailure(attempt: Attempt, write: boolean, status: number, temporary: boolean) {
  if (status === 401 || status === 403) return "access";
  if (attempt.issued) return "download";
  if (status === 404 || status === 412) {
    if (!write && attempt.input.action !== "issue" && (status === 404 || attempt.input.action !== "revoke")) return "review";
    return "unknown";
  }
  return !write || uncertainWrite(status, temporary) ? "unknown" : "rejected";
}

// A stopped request still guards its original package against use, but
// the server's version check prevents it from affecting a later revision.
export function packageLocks(attempts: Attempt[]) {
  const lockedThrough = new Map<string, number>();
  const withdrawing = new Set<string>();
  for (const attempt of attempts) {
    const { input } = attempt;
    if (input.action === "issue") continue;
    const { handoffId, handoffVersion } = input;
    const through = attempt.stopped ? handoffVersion : Infinity;
    lockedThrough.set(handoffId, Math.max(lockedThrough.get(handoffId) ?? 0, through));
    if (input.action === "revoke" && !attempt.stopped) withdrawing.add(handoffId + ":" + handoffVersion);
  }
  return {
    locked: (id: string, version: number) => version <= (lockedThrough.get(id) ?? 0),
    withdrawing: (id: string, version: number) => withdrawing.has(id + ":" + version),
  };
}

export function conflicts(attempts: Attempt[], command: AssistantHandoffCommand) {
  if (command.action === "issue") return attempts.some(({ input }) => input.action === "issue"
    && input.issueId === command.issueId && sameSelection(input.selection, command.selection));
  const locks = packageLocks(attempts);
  return command.action === "revoke" ? locks.withdrawing(command.handoffId, command.handoffVersion)
    : locks.locked(command.handoffId, command.handoffVersion);
}

// The capped list alone cannot disprove a commit. Only a higher version on
// this same package fences an earlier import/decision from taking effect now.
export function reviewAttempt(attempts: Attempt[], viewer: Viewer, board: AssistantHandoffBoard | undefined,
  reviewKey: string | undefined) {
  if (!reviewKey || !board || board.canManage !== viewer.roles.includes("owner")) return;
  const attempt = attempts.find(item => item.key === reviewKey);
  if (!attempt || attempt.input.action === "issue" || !isWaiting(attempt)
    || !currentAttempts([attempt], viewer, board).length) return;
  const { handoffId, handoffVersion } = attempt.input;
  const row = board.handoffs.find(item => item.id === handoffId);
  if (attempt.input.action === "revoke") {
    if (row && (row.version < handoffVersion || (!row.mine && !board.canManage))) return;
  } else if (!row?.mine || row.version <= handoffVersion) return;
  return { attempt, row };
}

// Only a board GET has this meaning. POST 404/412 can follow a commit.
export function isBoardDenial(status: number) {
  return status === 401 || status === 403 || status === 404 || status === 412;
}

// A 404 for the whole board hides all details. Keep only the session-bound
// withdrawal queries. A timeout or 5xx establishes no loss of authority.
export function afterBoardError(items: Attempt[], status: number) {
  if (!items.length || !isBoardDenial(status)) return items;
  if (status === 404) return items.filter(item => item.input.action === "revoke");
  return [];
}

// Never infer admission from the list. On a superseded import retain only
// the lookup coordinates and digest. An empty raw fails the command schema.
export function currentAttempts(items: Attempt[], viewer: Viewer, board?: AssistantHandoffBoard) {
  if (!items.length || expired(viewer.accessExpiresAt)) return [];
  if (board && (board.companyId !== viewer.companyId || board.userId !== viewer.userId
    || board.viewerRevision !== viewer.viewerRevision || expired(board.accessExpiresAt))) return [];
  const cards = new Map(viewer.cards.map(c => [c.issueId, c]));
  const rows = new Map(board?.handoffs.map(row => [row.id, row]));
  const current = items.filter(({ companyId, userId, viewerRevision, until, input, issued }) => {
    if (companyId !== viewer.companyId || userId !== viewer.userId || viewerRevision !== viewer.viewerRevision
      || until <= Date.now()) return false;
    if (input.action === "revoke") return true;
    const card = cards.get(input.issueId);
    if (!card || card.version !== input.expectedVersion || !executor(viewer, card)) return false;
    if (!board) return true;
    if (!board.enabled) return false;
    const id = input.action === "issue" ? issued?.id : input.handoffId;
    if (!id) return true;
    const row = rows.get(id);
    if (row?.mine && row.status === "rejected" && (input.action === "reject" || input.action === "confirm")) return true;
    if (!row?.mine || row.issueId !== card.issueId || row.cardVersion !== card.version || expired(row.expiresAt)) return false;
    if (issued) return row.status === "pending" && row.delegationId === issued.delegationId
      && row.packageDigest === issued.packageDigest;
    return row.status === "pending" || row.status === "imported" || row.status === "confirmed";
  });
  return current.map(item => {
    const { input } = item;
    if (input.action !== "import" || !input.raw) return item;
    const row = rows.get(input.handoffId);
    return row && row.version > input.handoffVersion ? withoutImportText(item) : item;
  });
}
