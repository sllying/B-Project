import type { QueryClient } from "@tanstack/react-query";
import { errorStatus } from "@/api/errors";
import { isTemporaryApiError } from "@/api/response";
import { queryKeys } from "@/lib/queryKeys";

type SessionState = {
  status: string;
  fetchStatus: string;
  isInvalidated: boolean;
  error?: unknown;
  fetchFailureReason?: unknown;
  data?: { session: { id: string; userId: string }; user: { id: string } } | null;
};

// A refetch error can still carry the previous login. It can identify
// the queue to suspend, but cannot authorize a read or a write.
export function temporaryLoginError(error: unknown) {
  const status = errorStatus(error);
  if (status === 401 || status === 403) return false;
  return isTemporaryApiError(error) || (status !== null && status >= 500)
    || (error instanceof DOMException && error.name === "TimeoutError");
}

export function loginState(state: SessionState | undefined, sessionId: string, userId: string) {
  if (!sessionId || !userId || userId === "local-board"
    || state?.data?.session?.id !== sessionId || state.data.session.userId !== userId
    || state.data.user?.id !== userId) return "lost";

  // TanStack also marks a failed refetch invalidated. Its error remains
  // during the next fetch, while fetchFailureReason resets and can then
  // report a new denial. Neither failure may mask a loss of access.
  if (state.isInvalidated && state.status !== "error") return "lost";
  if (state.fetchFailureReason != null && !temporaryLoginError(state.fetchFailureReason)) return "lost";
  if (state.error != null) return temporaryLoginError(state.error) ? "checking" : "lost";
  if (state.status !== "success") return "lost";
  return state.fetchStatus === "idle" && state.fetchFailureReason == null ? "current" : "checking";
}

export function watchReceiptLogin(app: QueryClient, onChange: (removed: boolean) => void) {
  const key = queryKeys.auth.session;
  return app.getQueryCache().subscribe(event => {
    if (event.type !== "updated" && event.type !== "removed" && event.type !== "added") return;
    if (event.query.queryKey.length === key.length && key.every((part, i) => event.query.queryKey[i] === part)) {
      onChange(event.type === "removed");
    }
  });
}
