import { hidesCompanyPage } from "@paperclipai/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, Building2, CircleCheck, FileSpreadsheet, MailPlus, PanelsTopLeft, Users } from "lucide-react";
import { accessApi } from "@/api/access";
import { useAccountIdentity } from "@/api/companies-query";
import { healthApi } from "@/api/health";
import { useCompany } from "@/context/CompanyContext";
import { useCompanyLiveEvent } from "@/context/LiveUpdatesProvider";
import { useHiddenSettings } from "@/hooks/useHiddenSettings";
import { DOUBLES_HOME_PATH } from "@/lib/company-home";
import { queryKeys } from "@/lib/queryKeys";
import { useMatch, useParams, useSearchParams } from "@/lib/router";
import { cn } from "@/lib/utils";
import { isPuqiWorkspace } from "./CloudAccessGate";
import { primarySidebarStyles } from "./primary-sidebar-styles";
import { SidebarCompanyMenu } from "./SidebarCompanyMenu";
import { SidebarNavItem } from "./SidebarNavItem";
import { SidebarSection } from "./SidebarSection";
import { Button } from "./ui/button";

export function PuqiSidebar() {
  const { selectedCompany, selectedCompanyId, loading, companyListUnavailable } = useCompany();
  const { companyPrefix } = useParams();
  const { current, userId, sessionId } = useAccountIdentity();
  const health = useQuery({ queryKey: queryKeys.health, queryFn: healthApi.get, enabled: false });
  const ready = health.isSuccess && health.data.status === "ok" && isPuqiWorkspace(health.data)
    && !loading && !companyListUnavailable && selectedCompany?.status === "active"
    && selectedCompany.id === selectedCompanyId && selectedCompany.issuePrefix.toUpperCase() === companyPrefix?.toUpperCase();
  return (
    <aside className={cn("flex h-full min-h-0 w-full flex-col", primarySidebarStyles.surface)}>
      <div className="flex h-(--sz-60px) shrink-0 items-center px-7 text-base font-semibold">B-Project</div>
      <nav aria-label="企业工作区" className={primarySidebarStyles.nav}>
        <div className={primarySidebarStyles.group}>
          <SidebarNavItem to={DOUBLES_HOME_PATH} label="岗位 AI 替身" icon={Bot} className="py-2 text-sm font-semibold" />
          <SidebarNavItem to="/issues" label="任务" icon={CircleCheck} />
          {ready && current && userId && userId !== "local-board" && sessionId && (
            <PuqiMemberLinks key={sessionId} userId={userId} companyId={selectedCompany.id} />
          )}
        </div>
        <SidebarSection label="切换企业">
          <div className="flex min-w-0">
            <SidebarCompanyMenu puqiWorkspace />
          </div>
          <SidebarNavItem to="/onboarding" label="新建企业" icon={Building2} />
        </SidebarSection>
      </nav>
    </aside>
  );
}

// Bootstrap omits roles. Keep only the navigation decision for this company,
// never the account profile or its other memberships. Pages enforce grants.
function PuqiMemberLinks({ userId, companyId }: { userId: string; companyId: string }) {
  const client = useQueryClient();
  const { hidden, loaded } = useHiddenSettings();
  const membersPage = useMatch("/:companyPrefix/company/settings/members");
  const [search] = useSearchParams();
  const queryKey = [...queryKeys.access.currentBoardAccess, userId, "puqi-navigation", companyId];
  const access = useQuery({
    queryKey,
    gcTime: 0,
    staleTime: 0,
    retry: false,
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
    queryFn: async ({ signal }) => {
      const board = await accessApi.getCurrentBoardAccess({ signal, fresh: true, cache: "no-store" });
      if (board.userId !== userId || board.user?.id !== userId || board.source !== "session"
        || board.keyId !== null || !board.companyIds.includes(companyId)) return null;
      const role = board.memberships?.find(m => m.companyId === companyId && m.status === "active")?.membershipRole;
      if (role === "owner" || role === "admin") return "manager";
      return role === "operator" || role === "viewer" || role === "member" ? "member" : null;
    },
  });
  useCompanyLiveEvent(event => {
    if (event.companyId === companyId && event.type === "activity.logged" && event.payload.entityType === "company_membership") {
      // Supersede even a pending first read. Keep the observer's fetch
      // count intact across a second login to the same account.
      const filter = { queryKey, exact: true };
      void client.cancelQueries(filter).then(() => client.invalidateQueries(filter));
    }
  });
  if (access.isError) {
    return <Button size="sm" variant="ghost" disabled={access.isFetching} onClick={() => void access.refetch()}>
      重新核对成员权限
    </Button>;
  }
  if (!access.isFetchedAfterMount || access.fetchStatus !== "idle" || !access.data
    || client.getQueryState(queryKey)?.isInvalidated) return null;
  const showMembers = access.data === "manager" && loaded && !hidesCompanyPage(hidden, "company.members");
  const hideInvites = hidesCompanyPage(hidden, "company.invites");
  const invitesTab = !hideInvites && search.get("tab") === "invites";
  return <>
    <SidebarNavItem to="/coordination" label="协作工作台" icon={PanelsTopLeft} />
    <SidebarNavItem to="/quotes" label="询价单" icon={FileSpreadsheet} />
    {showMembers && <>
      <SidebarNavItem to="/company/settings/members" label="成员" icon={Users} active={!!membersPage && !invitesTab} />
      {!hideInvites && (
        <SidebarNavItem to="/company/settings/members?tab=invites" label="邮箱邀请" icon={MailPlus} active={!!membersPage && invitesTab} />
      )}
    </>}
  </>;
}
