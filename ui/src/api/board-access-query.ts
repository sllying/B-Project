import type { QueryClient } from "@tanstack/react-query";
import type { BoardBootstrap, BoardBootstrapSession } from "@paperclipai/shared";
import { accessApi } from "./access";
import { ApiError, detachInflightGet } from "./client";
import { hasUnverifiedSession } from "../lib/cached-session";
import { queryKeys } from "../lib/queryKeys";

// The setup overlay outlives the route gate. Only the mounted gate knows
// which login it opened for. Keep that fact out of the persisted account
// cache and let the overlay observe the same reads without starting its own.
function createBoardGate(client: QueryClient) {
  type Login = { userId: string; sessionId: string; bootstrap: BoardBootstrap["boardAccess"] | undefined };
  let active: Login | null = null;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach(listener => listener());
  return {
    open(userId: string, sessionId: string, bootstrap: Login["bootstrap"]) {
      const login = { userId, sessionId, bootstrap };
      active = login;
      notify();
      return () => {
        if (active !== login) return;
        active = null;
        notify();
      };
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      // Invalidation alone can leave a query's data and status unchanged.
      const unsubscribe = client.getQueryCache().subscribe(({ type, query }) => {
        if (type !== "updated" && type !== "removed") return;
        const [root] = query.queryKey;
        if (root === queryKeys.auth.session[0] || root === queryKeys.access.currentBoardAccess[0]) listener();
      });
      return () => { listeners.delete(listener); unsubscribe(); };
    },
    getSnapshot() {
      if (!active || hasUnverifiedSession(client)) return null;
      const { userId, sessionId } = active;
      const session = client.getQueryState<BoardBootstrapSession | null>(queryKeys.auth.session);
      const board = client.getQueryState<BoardBootstrap["boardAccess"]>([...queryKeys.access.currentBoardAccess, userId]);
      return session?.status === "success" && !session.isInvalidated && session.data?.user.id === userId
        && session.data.session?.userId === userId && session.data.session.id === sessionId
        && session.data.boardBootstrap?.boardAccess === active.bootstrap
        && board?.status === "success" && !board.isInvalidated && board.data?.userId === userId
        && (board.data.isInstanceAdmin || board.data.companyIds.length > 0) ? board.data : null;
    },
  };
}

const gates = new WeakMap<QueryClient, ReturnType<typeof createBoardGate>>();
export function boardGate(client: QueryClient) {
  let gate = gates.get(client);
  if (!gate) {
    gate = createBoardGate(client);
    gates.set(client, gate);
  }
  return gate;
}

export function boardAccessQueryOptions(
  userId: string | null,
  bootstrap: BoardBootstrap | undefined,
  updatedAt: number,
  onAccountChanged: () => void,
) {
  const initialData = userId && bootstrap?.userId === userId && bootstrap.boardAccess.userId === userId
    ? bootstrap.boardAccess
    : undefined;
  return {
    queryKey: [...queryKeys.access.currentBoardAccess, userId] as const,
    initialData,
    initialDataUpdatedAt: initialData ? updatedAt : undefined,
    queryFn: async (): Promise<BoardBootstrap["boardAccess"]> => {
      // Path-only request coalescing must not join reads from two accounts.
      detachInflightGet("/cli-auth/me");
      const access = await accessApi.getCurrentBoardAccess();
      if (access.userId !== userId) {
        onAccountChanged();
        throw new ApiError("The signed-in account changed. Checking your session again.", 401, { code: "session_changed" });
      }
      return { userId: access.userId, isInstanceAdmin: access.isInstanceAdmin, companyIds: access.companyIds };
    },
  };
}
