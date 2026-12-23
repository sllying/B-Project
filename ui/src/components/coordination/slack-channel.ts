import type { QueryState } from "@tanstack/react-query";
import type {
  BoardBootstrapSession, CoordinationBoard, SlackChannelBinding, SlackChannelBoard, SlackChannelCommand,
  SlackChannelGroup, SlackChannelResult,
} from "@paperclipai/shared";

type Identity = { session: BoardBootstrapSession["session"]; user: Pick<BoardBootstrapSession["user"], "id"> };
type SessionState = Pick<QueryState<Identity | null>, "status" | "fetchStatus" | "isInvalidated" | "data">;

export function channelSession(state: SessionState | undefined, id: string | undefined, userId: string) {
  if (!id || state?.status !== "success" || state.isInvalidated || state.data?.session?.id !== id
    || state.data.user?.id !== userId || state.data.session.userId !== userId) return "lost";
  return state.fetchStatus === "idle" ? "verified" : "refreshing";
}

// A visible desktop window can lose focus without leaving the document.
// The browser may send several restore events for one suspension.
export function watchChannelPage({ conceal, pause, resume }: {
  conceal: () => void;
  pause: (leaving: boolean) => void;
  resume: () => void;
}) {
  let suspended = false;
  function leave() {
    suspended = true;
    pause(true);
  }
  function restore() {
    if (!suspended || document.visibilityState !== "visible") return;
    suspended = false;
    resume();
  }
  function visibility() {
    if (document.visibilityState === "visible") restore();
    else if (!suspended) {
      suspended = true;
      pause(false);
    }
  }
  window.addEventListener("blur", conceal);
  window.addEventListener("pagehide", leave);
  window.addEventListener("pageshow", restore);
  window.addEventListener("focus", restore);
  document.addEventListener("visibilitychange", visibility);
  return () => {
    window.removeEventListener("blur", conceal);
    window.removeEventListener("pagehide", leave);
    window.removeEventListener("pageshow", restore);
    window.removeEventListener("focus", restore);
    document.removeEventListener("visibilitychange", visibility);
  };
}

export function groupBindings(bindings: SlackChannelBinding[]) {
  const byGroup = new Map<string, SlackChannelBinding[]>();
  for (const binding of bindings) {
    const rows = byGroup.get(binding.groupId);
    if (rows) rows.push(binding);
    else byGroup.set(binding.groupId, [binding]);
  }
  return byGroup;
}

export function activeGroup(group: SlackChannelGroup, now: number) {
  return group.status === "active" && Date.parse(group.expiresAt) > now;
}

export function canIssue(binding: SlackChannelBinding, userId: string, now: number) {
  return binding.mine && binding.userId === userId && binding.status === "pending" && Date.parse(binding.expiresAt) > now;
}

export function grantLimit(installationExpiresAt?: string | null, group?: SlackChannelGroup) {
  return Math.min(installationExpiresAt ? Date.parse(installationExpiresAt) : Infinity,
    group ? Date.parse(group.expiresAt) : Infinity);
}

// A projection may expire because of an unrelated row. Only the original
// binding and its parents bound the lifetime of a read-only receipt lookup.
export function nonceGrantDeadline(board: SlackChannelBoard, binding: SlackChannelBinding, now: number) {
  const group = board.groups.find(g => g.id === binding.groupId);
  if (!group || !activeGroup(group, now)) return 0;
  return Math.min(Date.parse(binding.expiresAt), grantLimit(board.installationExpiresAt, group));
}

export function grantDraft(board: SlackChannelBoard, group?: SlackChannelGroup) {
  return {
    companyId: board.companyId, ownerId: board.userId, viewerRevision: board.viewerRevision,
    installation: board.installationRevision, groupId: group?.id, version: group?.version,
    deadline: grantLimit(board.installationExpiresAt, group),
    userId: "", externalId: "", hourlyLimit: "", expiresAt: "",
  };
}

export type GrantDraft = ReturnType<typeof grantDraft>;

// Keep only the inputs while a fresh projection is pending. The component
// is scoped to one viewer and drops the draft on logout or session change.
export function canResumeGrant(
  draft: GrantDraft, board: SlackChannelBoard | undefined, members: ReadonlyMap<string, string>, now: number,
) {
  if (draft.deadline <= now || (draft.userId && !members.has(draft.userId))) return false;
  if (!board) return true;
  if (board.companyId !== draft.companyId || board.userId !== draft.ownerId || board.viewerRevision !== draft.viewerRevision
    || !board.canManage || !board.enabled || board.installationRevision !== draft.installation
    || grantLimit(board.installationExpiresAt) <= now) return false;
  return !draft.groupId || board.groups.some(group =>
    group.id === draft.groupId && group.version === draft.version && activeGroup(group, now));
}

// A committed revocation removes the row. Issuing a code changes its version.
// Neither effect should prevent a read-only lookup of the original request.
export function canCheckReceipt(
  board: SlackChannelBoard, members: CoordinationBoard["members"], input: SlackChannelCommand, now: number,
) {
  if (board.accessExpiresAt && Date.parse(board.accessExpiresAt) <= now) return false;
  if (input.action === "revokeMember") {
    const binding = board.bindings.find(b => b.id === input.bindingId);
    return !binding || board.canManage || (binding.mine && binding.userId === board.userId);
  }
  if (input.action === "revokeGroup") return board.canManage;
  if (!board.enabled || input.installationRevision !== board.installationRevision) return false;
  if (input.action === "issueNonce") {
    return board.bindings.some(b => b.id === input.bindingId && b.mine && b.userId === board.userId
      && (b.status === "pending" || b.status === "bound") && nonceGrantDeadline(board, b, now) > now);
  }
  if (!board.canManage || Date.parse(input.expiresAt) <= now) return false;
  return input.action === "grantGroup" || (members.some(m => m.userId === input.userId)
    && board.groups.some(g => g.id === input.groupId && activeGroup(g, now)));
}

// A disabled installation can no longer issue grants or codes. Existing
// permissions can still be removed, including stale member generations.
export function canSubmit(
  board: SlackChannelBoard, members: CoordinationBoard["members"], input: SlackChannelCommand, now: number,
) {
  if (board.accessExpiresAt && Date.parse(board.accessExpiresAt) <= now) return false;
  if ("installationRevision" in input && (!board.enabled || input.installationRevision !== board.installationRevision)) return false;
  if ("expiresAt" in input && !(Date.parse(input.expiresAt) > now
    && Date.parse(input.expiresAt) <= grantLimit(board.installationExpiresAt))) return false;
  if (input.action === "grantGroup") return board.canManage;
  if ("groupId" in input) {
    const group = board.groups.find(g => g.id === input.groupId);
    if (!board.canManage || !group || group.version !== input.expectedVersion) return false;
    return input.action === "revokeGroup" || (activeGroup(group, now)
      && members.some(m => m.userId === input.userId)
      && Date.parse(input.expiresAt) <= Date.parse(group.expiresAt));
  }
  const binding = board.bindings.find(b => b.id === input.bindingId);
  if (!binding || binding.version !== input.expectedVersion) return false;
  if (input.action === "revokeMember") return board.canManage || (binding.mine && binding.userId === board.userId);
  return canIssue(binding, board.userId, now) && nonceGrantDeadline(board, binding, now) > now;
}

export interface BindingCode extends Pick<SlackChannelBoard, "companyId" | "userId" | "viewerRevision"> {
  value: string;
  deadline: number;
  bindingId: string;
  groupId: string;
  version: number;
  installationRevision: string;
  expiresAt: string;
}

// A GET may invalidate a code, but can never supply or reconstruct one.
export function codeMatches(code: BindingCode, board: SlackChannelBoard, now: number) {
  if (code.companyId !== board.companyId || code.userId !== board.userId || code.viewerRevision !== board.viewerRevision
      || !board.enabled || board.installationRevision !== code.installationRevision || code.deadline <= now
      || (board.accessExpiresAt && Date.parse(board.accessExpiresAt) <= now)) return false;
  const binding = board.bindings.find(b => b.id === code.bindingId);
  return !!binding && binding.groupId === code.groupId && canIssue(binding, board.userId, now) && binding.version === code.version
    && binding.nonceExpiresAt === code.expiresAt && nonceGrantDeadline(board, binding, now) > now;
}

export function issuedCode(command: SlackChannelCommand, { board, nonce, receipt }: SlackChannelResult, now: number) {
  if (command.action !== "issueNonce" || !nonce || receipt.replayed) return null;
  const binding = board.bindings.find(b => b.id === command.bindingId);
  if (!binding || binding.version <= command.expectedVersion) return null;
  const code: BindingCode = {
    companyId: board.companyId, userId: board.userId, viewerRevision: board.viewerRevision, groupId: binding.groupId,
    ...nonce, bindingId: binding.id, version: binding.version, installationRevision: command.installationRevision,
    deadline: Math.min(Date.parse(nonce.expiresAt), nonceGrantDeadline(board, binding, now), now + 300_000,
      board.accessExpiresAt ? Date.parse(board.accessExpiresAt) : Infinity),
  };
  return codeMatches(code, board, now) ? code : null;
}
