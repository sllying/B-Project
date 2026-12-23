import { useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { AuthSession } from "@paperclipai/shared";
import { accessApi } from "@/api/access";
import { useAccountIdentity } from "@/api/companies-query";
import { healthApi, type HealthStatus } from "@/api/health";
import { Button } from "@/components/ui/button";
import { useCompanyLiveEvent } from "@/context/LiveUpdatesProvider";
import { hasUnverifiedSession } from "@/lib/cached-session";
import { queryKeys } from "@/lib/queryKeys";

// Health can be restored from disk. Only this visit's response may opt the
// page into native export or deletion, including on an older server.
export function useCompanyPolicy() {
  const health = useQuery({
    queryKey: queryKeys.health,
    queryFn: healthApi.get,
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
    retry: false,
  });
  const checked = health.isFetchedAfterMount && health.isSuccess && health.data.status === "ok";
  return {
    native: checked && health.data?.bprojectCompanyControls !== true,
    controlled: checked && health.data?.bprojectCompanyControls === true,
    failed: health.isFetchedAfterMount && !checked && !health.isFetching,
    retry: () => { void health.refetch(); },
  };
}

export function CompanyControlsStatus({ failed, retry }: { failed: boolean; retry: () => void }) {
  return (
    <div role="status" className="flex items-center gap-3 text-sm text-muted-foreground">
      {failed ? "无法确认企业权限，请重试。" : "正在确认企业权限…"}
      {failed && <Button variant="outline" size="sm" onClick={retry}>重试</Button>}
    </div>
  );
}

export function useCompanyManagement(companyId?: string | null) {
  const policy = useCompanyPolicy();
  const client = useQueryClient();
  const identity = useAccountIdentity();
  const session = client.getQueryData<AuthSession | null>(queryKeys.auth.session);
  const personalSession = identity.current && identity.userId !== "local-board" &&
    !!session?.session?.id && session.session.userId === identity.userId;
  const userId = personalSession ? identity.userId : null;
  // The board bootstrap has no roles. Use the full native projection and
  // retain only the companies this session owns, never an instance-admin override.
  const key = [...queryKeys.access.currentBoardAccess, userId, "company-controls", companyId] as const;
  const access = useQuery({
    queryKey: key,
    enabled: policy.controlled && !!userId,
    queryFn: async ({ signal }) => {
      const board = await accessApi.getCurrentBoardAccess({ signal, fresh: true, cache: "no-store" });
      if (board.userId !== userId) {
        if (!signal.aborted) void client.invalidateQueries({ queryKey: queryKeys.auth.session, exact: true });
        throw new Error("登录账号已变更，请刷新页面。");
      }
      if (board.source !== "session" || board.keyId != null || board.user?.id !== userId) return [];
      return (board.memberships ?? [])
        .filter((member) => member.status === "active" && member.membershipRole === "owner")
        .map((member) => member.companyId);
    },
    gcTime: 0,
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
    retry: false,
  });
  useCompanyLiveEvent((event) => {
    if (policy.controlled && event.type === "activity.logged" && event.payload.entityType === "company_membership") {
      void client.resetQueries({ queryKey: key, exact: true });
    }
  });
  const owners = useMemo(() => new Set(access.data), [access.data]);
  const verified = !!userId && access.isFetchedAfterMount && access.isSuccess;
  const canManage = (id: string) => policy.native || (policy.controlled && verified && owners.has(id));

  // A stale click, an already-open menu or the completion of a logo upload
  // can run before React commits a policy, account or membership change.
  function assertCanManage(id: string, operation?: "delete") {
    const health = client.getQueryState<HealthStatus>(queryKeys.health);
    if (health?.status === "success" && !health.isInvalidated && health.data?.status === "ok") {
      if (policy.native && health.data.bprojectCompanyControls !== true) return;
      const currentSession = client.getQueryState<AuthSession | null>(queryKeys.auth.session);
      const current = client.getQueryState<string[]>(key);
      const sameAccount = currentSession?.status === "success" && !currentSession.isInvalidated &&
        !hasUnverifiedSession(client) && currentSession.data?.user.id === userId &&
        currentSession.data?.session?.userId === userId && currentSession.data?.session?.id === session?.session?.id;
      if (operation !== "delete" && policy.controlled && health.data.bprojectCompanyControls === true &&
        canManage(id) && sameAccount && current?.status === "success" &&
        !current.isInvalidated && current.data?.includes(id)) return;
    }
    throw new Error("企业权限已变更，请刷新后重试。");
  }

  return {
    native: policy.native,
    userId,
    canManage,
    assertCanManage,
    ready: policy.native || (policy.controlled && verified),
    failed: policy.failed || (policy.controlled && (identity.failed || (identity.current && !userId) || access.isError)),
    retry: () => {
      if (!policy.controlled) policy.retry();
      else if (!userId) void client.invalidateQueries({ queryKey: queryKeys.auth.session, exact: true });
      else void access.refetch();
    },
  };
}
