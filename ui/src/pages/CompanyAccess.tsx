import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  HUMAN_COMPANY_MEMBERSHIP_ROLE_LABELS,
  hidesCompanyPage,
  type Agent,
} from "@paperclipai/shared";
import { Shield, ShieldCheck, Trash2, UserPlus } from "lucide-react";
import { accessApi, isPuqiMemberInvite, type CompanyMember } from "@/api/access";
import { authApi } from "@/api/auth";
import { healthApi } from "@/api/health";
import { agentsApi } from "@/api/agents";
import { cloudApi } from "@/api/cloud";
import { issuesApi } from "@/api/issues";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useToast } from "@/context/ToastContext";
import { Link, Navigate, useSearchParams } from "@/lib/router";
import { queryKeys } from "@/lib/queryKeys";
import { cloudStackInviteUrl } from "@/lib/cloudLinks";
import { usePluginSlots } from "@/plugins/slots";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { PageTabBar } from "@/components/PageTabBar";
import { useHiddenSettings } from "@/hooks/useHiddenSettings";
import { InvitesSection } from "@/components/access/InvitesSection";
import { describeError } from "@/api/errors";

const reassignmentIssueStatuses = "backlog,todo,in_progress,in_review,blocked,failed,timed_out";
type EditableMemberStatus = "pending" | "active" | "suspended";
const puqiRoles = { owner: "所有者", admin: "管理员", operator: "成员", viewer: "只读" };
const puqiStatuses = { pending: "待处理", active: "正常", suspended: "已暂停", archived: "已归档" };

export function CompanyAccess() {
  const { selectedCompany, selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { pushToast } = useToast();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  // CloudAccessGate owns both reads. Observe its current deployment and identity.
  const { data: health } = useQuery({ queryKey: queryKeys.health, queryFn: healthApi.get, enabled: false });
  const { data: session } = useQuery({ queryKey: queryKeys.auth.session, queryFn: authApi.getSession, enabled: false });
  const puqi = health?.puqiWorkspace === true;
  const personalAccount = session?.session?.id && session.session.userId === session.user.id ? session.user.id : null;
  const cloud = health?.cloud;
  const cloudStacksQuery = useQuery({
    queryKey: queryKeys.cloud.stacks,
    queryFn: () => cloudApi.listStacks(),
    enabled: Boolean(cloud && selectedCompanyId),
    staleTime: 30_000,
  });
  const cloudStacksView = useQueryView(cloudStacksQuery);
  const currentStack = cloudStacksQuery.data?.stacks.find((stack) => stack.isCurrent);
  // Company roles can differ from Cloud roles. Only the current stack's
  // owner/admin may invite, even if another portfolio entry grants ownership.
  const cloudInviteUrl = cloud && cloudStacksView.kind !== "error" &&
    (currentStack?.role === "owner" || currentStack?.role === "admin")
    ? cloudStackInviteUrl(cloud.cloudBaseUrl, currentStack.stackSlug)
    : null;
  // Invites render as a tab of this page; `company.invites` hides just that
  // tab while `company.members` (the route gate) hides the whole page.
  const { hidden: hiddenSettings } = useHiddenSettings();
  const requestedTab = searchParams.get("tab") === "invites" ? "invites" : "members";
  const handleTabChange = (value: string) => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value === "invites") {
          next.set("tab", "invites");
        } else {
          next.delete("tab");
        }
        return next;
      },
      { replace: true },
    );
  };
  const [editingMemberId, setEditingMemberId] = useState<string | null>(null);
  const [removingMemberId, setRemovingMemberId] = useState<string | null>(null);
  const [reassignmentTarget, setReassignmentTarget] = useState<string>("__unassigned");
  const [draftRole, setDraftRole] = useState<CompanyMember["membershipRole"]>(null);
  const [draftStatus, setDraftStatus] = useState<EditableMemberStatus>("active");

  useEffect(() => {
    setBreadcrumbs([
      { label: selectedCompany?.name ?? "Organization", href: "/dashboard" },
      { label: puqi ? "公司设置" : "Settings", href: "/company/settings" },
      { label: puqi ? "成员" : "Members" },
    ]);
  }, [selectedCompany?.name, setBreadcrumbs, puqi]);

  const membersKey = queryKeys.access.companyMembers(selectedCompanyId ?? "");
  const membersQuery = useQuery({
    queryKey: puqi ? [...membersKey, personalAccount] : membersKey,
    queryFn: ({ signal }) => accessApi.listMembers(selectedCompanyId!, puqi ? { signal, fresh: true, cache: "no-store" } : undefined),
    enabled: !!selectedCompanyId && (!puqi || !!personalAccount),
    refetchOnMount: puqi ? "always" : true,
    ...(puqi && { staleTime: 0 }),
  });
  const membersView = useQueryView(membersQuery);

  // users:invite and joins:approve do not require users:manage_permissions.
  // A 403 must never reveal a cached roster. Recheck this company's role and
  // let the invite and request endpoints enforce their own permission grants.
  const checkMembership = puqi && membersView.errorKind === "forbidden" && !!personalAccount && !!selectedCompanyId;
  const membershipQuery = useQuery({
    queryKey: [...queryKeys.access.currentBoardAccess, personalAccount, "puqi-invites", selectedCompanyId],
    enabled: checkMembership,
    staleTime: 0,
    queryFn: async ({ signal }) => {
      const board = await accessApi.getCurrentBoardAccess({ signal, fresh: true, cache: "no-store" });
      if (board.userId !== personalAccount || board.source !== "session" || board.keyId) return false;
      return board.memberships?.some((membership) => membership.companyId === selectedCompanyId &&
        membership.status === "active" && (membership.membershipRole === "admin" || membership.membershipRole === "owner")) === true;
    },
  });
  const managerWithoutRoster = checkMembership && membershipQuery.isFetchedAfterMount &&
    membershipQuery.isSuccess && membershipQuery.data;
  const rosterReady = !puqi || (!!personalAccount && membersQuery.isFetchedAfterMount && membersQuery.isSuccess);
  const access = rosterReady && membersView.kind !== "error" ? membersQuery.data?.access : undefined;
  const isManager = access?.currentUserRole === "owner" || access?.currentUserRole === "admin";
  const canApprove = managerWithoutRoster || ((!puqi || isManager) && !!access?.canApproveJoinRequests);
  const canInvite = managerWithoutRoster || (isManager && !!access?.canInviteUsers);
  const hideInvitesTab = hidesCompanyPage(hiddenSettings, "company.invites") || (puqi && !canInvite);
  const activeTab = hideInvitesTab ? "members" : requestedTab;

  const agentsQuery = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId ?? ""),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId && (!puqi || !!removingMemberId),
  });

  const requestsKey = queryKeys.access.joinRequests(selectedCompanyId ?? "", "pending_approval");
  const joinRequestsQuery = useQuery({
    queryKey: puqi ? [...requestsKey, "human", personalAccount] : requestsKey,
    queryFn: ({ signal }) => puqi
      ? accessApi.listJoinRequests(selectedCompanyId!, "pending_approval", "human", { signal, fresh: true, cache: "no-store" })
      : accessApi.listJoinRequests(selectedCompanyId!, "pending_approval"),
    enabled: !!selectedCompanyId && canApprove,
    refetchOnMount: puqi ? "always" : true,
    ...(puqi && { staleTime: 0 }),
  });

  const refreshAccessData = async () => {
    if (!selectedCompanyId) return;
    await queryClient.invalidateQueries({ queryKey: queryKeys.access.companyMembers(selectedCompanyId) });
    await queryClient.invalidateQueries({ queryKey: queryKeys.access.companyUserDirectory(selectedCompanyId) });
    await queryClient.invalidateQueries({ queryKey: queryKeys.access.joinRequests(selectedCompanyId, "pending_approval") });
  };

  const updateMemberMutation = useMutation({
    mutationFn: async (input: { memberId: string; membershipRole: CompanyMember["membershipRole"]; status: EditableMemberStatus }) => {
      return accessApi.updateMember(selectedCompanyId!, input.memberId, {
        membershipRole: input.membershipRole,
        status: input.status,
      });
    },
    onSuccess: async () => {
      setEditingMemberId(null);
      await refreshAccessData();
      pushToast({
        title: puqi ? "已更新成员" : "Member updated",
        tone: "success",
      });
    },
    onError: (error) => {
      pushToast({
        title: puqi ? "无法更新成员" : "Failed to update member",
        body: describeError(error).body,
        tone: "error",
      });
    },
  });

  const approveJoinRequestMutation = useMutation({
    mutationFn: (requestId: string) => accessApi.approveJoinRequest(selectedCompanyId!, requestId),
    onSuccess: async () => {
      await refreshAccessData();
      pushToast({
        title: puqi ? "已通过加入申请" : "Join request approved",
        tone: "success",
      });
    },
    onError: (error) => {
      pushToast({
        title: puqi ? "无法通过申请" : "Failed to approve join request",
        body: puqi ? "请确认邀请仍有效，且你有审批权限。" : describeError(error).body,
        tone: "error",
      });
    },
  });

  const rejectJoinRequestMutation = useMutation({
    mutationFn: (requestId: string) => accessApi.rejectJoinRequest(selectedCompanyId!, requestId),
    onSuccess: async () => {
      await refreshAccessData();
      pushToast({
        title: puqi ? "已拒绝加入申请" : "Join request rejected",
        tone: "success",
      });
    },
    onError: (error) => {
      pushToast({
        title: puqi ? "无法拒绝申请" : "Failed to reject join request",
        body: puqi ? "请刷新页面，确认申请仍待审批。" : describeError(error).body,
        tone: "error",
      });
    },
  });

  const editingMember = useMemo(
    () => membersView.kind === "error" ? null : membersQuery.data?.members.find((member) => member.id === editingMemberId) ?? null,
    [editingMemberId, membersQuery.data?.members, membersView.kind],
  );
  const removingMember = useMemo(
    () => membersView.kind === "error" ? null : membersQuery.data?.members.find((member) => member.id === removingMemberId) ?? null,
    [removingMemberId, membersQuery.data?.members, membersView.kind],
  );

  const assignedIssuesQuery = useQuery({
    queryKey: ["access", "member-assigned-issues", selectedCompanyId ?? "", removingMember?.principalId ?? ""],
    queryFn: () =>
      issuesApi.list(selectedCompanyId!, {
        assigneeUserId: removingMember!.principalId,
        status: reassignmentIssueStatuses,
      }),
    enabled: !!selectedCompanyId && !!removingMember,
  });

  const archiveMemberMutation = useMutation({
    mutationFn: async (input: { memberId: string; target: string }) => {
      const reassignment =
        input.target.startsWith("agent:")
          ? { assigneeAgentId: input.target.slice("agent:".length), assigneeUserId: null }
          : input.target.startsWith("user:")
            ? { assigneeAgentId: null, assigneeUserId: input.target.slice("user:".length) }
            : null;
      return accessApi.archiveMember(selectedCompanyId!, input.memberId, { reassignment });
    },
    onSuccess: async (result) => {
      setRemovingMemberId(null);
      setReassignmentTarget("__unassigned");
      await refreshAccessData();
      if (selectedCompanyId) {
        await queryClient.invalidateQueries({ queryKey: queryKeys.issues.list(selectedCompanyId) });
        await queryClient.invalidateQueries({ queryKey: queryKeys.issues.listAssignedToMe(selectedCompanyId) });
        await queryClient.invalidateQueries({ queryKey: queryKeys.issues.listTouchedByMe(selectedCompanyId) });
      }
      pushToast({
        title: puqi ? "已移除成员" : "Member removed",
        body:
          result.reassignedIssueCount > 0
            ? `${result.reassignedIssueCount} assigned task${result.reassignedIssueCount === 1 ? "" : "s"} cleaned up.`
            : undefined,
        tone: "success",
      });
    },
    onError: (error) => {
      pushToast({
        title: puqi ? "无法移除成员" : "Failed to remove member",
        body: describeError(error).body,
        tone: "error",
      });
    },
  });

  useEffect(() => {
    if (!editingMember) return;
    setDraftRole(editingMember.membershipRole);
    setDraftStatus(isEditableMemberStatus(editingMember.status) ? editingMember.status : "suspended");
  }, [editingMember]);

  useEffect(() => {
    if (!removingMember) return;
    setReassignmentTarget("__unassigned");
  }, [removingMember]);

  if (!selectedCompanyId) {
    return <div className="text-sm text-muted-foreground">{puqi ? "请先选择公司。" : "Select an organization to manage access."}</div>;
  }

  if (puqi && !personalAccount) {
    return <p role="alert" className="text-sm text-destructive">请用个人账号重新登录。</p>;
  }

  if (membersQuery.isLoading || membersView.kind === "reconnecting" || (puqi && !membersQuery.isFetchedAfterMount) ||
      (checkMembership && membershipQuery.isFetching && !managerWithoutRoster)) {
    return <div className="text-sm text-muted-foreground">{puqi ? "正在确认公司权限…" : "Loading organization access…"}</div>;
  }

  if ((membersView.kind === "error" || !rosterReady) && !managerWithoutRoster) {
    if (checkMembership && membershipQuery.isError) {
      return <Button variant="outline" onClick={() => void membershipQuery.refetch()}>重新确认公司权限</Button>;
    }
    if (membersView.errorKind === "forbidden") {
      return <div className="text-sm text-destructive">{puqi ? "你没有管理这家公司成员的权限。" : "You do not have permission to manage organization members."}</div>;
    }
    if (puqi) {
      return <Button variant="outline" disabled={membersQuery.isFetching} onClick={membersView.retry}>重新读取公司成员</Button>;
    }
    return (
      <QueryErrorState
        size="page"
        error={membersQuery.error}
        action="load organization members"
        onRetry={membersView.retry}
        retrying={membersView.isFetching}
      />
    );
  }

  if (puqi && !managerWithoutRoster && !isManager) {
    return <p role="alert" className="text-sm text-destructive">你没有管理这家公司成员的权限。</p>;
  }

  const members = managerWithoutRoster ? [] : membersQuery.data?.members ?? [];
  const checkingRequests = joinRequestsQuery.isLoading || (puqi && !joinRequestsQuery.isFetchedAfterMount);
  const pendingHumanJoinRequests = checkingRequests ? [] :
    joinRequestsQuery.data?.filter((request) => request.requestType === "human" &&
      (!puqi || (request.companyId === selectedCompanyId && isPuqiMemberInvite(request.invite)))) ?? [];
  const joinRequestActionPending =
    approveJoinRequestMutation.isPending || rejectJoinRequestMutation.isPending;
  const activeReassignmentUsers = members.filter(
    (member) =>
      member.status === "active" &&
      member.principalType === "user" &&
      member.id !== removingMemberId,
  );
  const activeReassignmentAgents = (agentsQuery.data ?? []).filter(isAssignableAgent);
  const assignedIssues = assignedIssuesQuery.data ?? [];

  return (
    <div className="min-w-0 max-w-6xl space-y-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <ShieldCheck className="h-5 w-5 text-muted-foreground" />
          <h1 className="text-lg font-semibold">{puqi ? "公司成员" : "Organization Members"}</h1>
        </div>
        {!puqi && cloudInviteUrl && (
          <Button asChild>
            <a href={cloudInviteUrl}><UserPlus />Invite people</a>
          </Button>
        )}
      </div>

      <Tabs value={activeTab} onValueChange={handleTabChange} className="flex min-w-0 max-w-full flex-col gap-4">
        {!hideInvitesTab && (
          <PageTabBar
            items={[
              { value: "members", label: puqi ? (managerWithoutRoster ? "加入申请" : "成员") : "Members" },
              { value: "invites", label: puqi ? "邀请成员" : "Invites" },
            ]}
            align="start"
            value={activeTab}
            onValueChange={handleTabChange}
          />
        )}
        <TabsContent value="members" className="min-w-0 max-w-full space-y-8">

      {!puqi && access && !access.currentUserRole && (
        <div className="rounded-xl bg-amber-500/10 px-4 py-3 text-sm text-amber-800 dark:text-amber-200">
          This account can manage access here through instance-admin privileges, but it does not currently hold an active organization membership.
        </div>
      )}

      <section className="min-w-0 max-w-full space-y-4">
        {puqi && canApprove && (
          <div className="flex items-center justify-between gap-2 text-sm text-muted-foreground">
            <span>{joinRequestsQuery.isError ? "无法读取加入申请，请确认审批权限。" :
              checkingRequests ? "正在读取加入申请…" :
                pendingHumanJoinRequests.length ? "请核对申请人身份和权限后再通过。" : "暂无待审批的加入申请。"}</span>
            <Button variant="ghost" size="sm" disabled={joinRequestsQuery.isFetching}
              onClick={() => void joinRequestsQuery.refetch()}>刷新申请</Button>
          </div>
        )}
        {canApprove && !joinRequestsQuery.isError && pendingHumanJoinRequests.length > 0 ? (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold">{puqi ? "加入申请" : "Pending human joins"}</h3>
                {!puqi && <p className="text-sm text-muted-foreground">
                  Review pending join requests before they become active organization members.
                </p>}
              </div>
              <Badge variant="outline">{pendingHumanJoinRequests.length}{puqi ? " 条待审批" : " pending"}</Badge>
            </div>
            <div className="space-y-3">
              {pendingHumanJoinRequests.map((request) => (
                <PendingJoinRequestCard
                  key={request.id}
                  title={
                    request.requesterUser?.name ||
                    request.requestEmailSnapshot ||
                    request.requestingUserId ||
                    (puqi ? "申请人" : "Unknown human requester")
                  }
                  subtitle={
                    puqi ? `邀请人 · ${request.invite?.invitedByUser?.name || "公司管理员"}` : request.requesterUser?.email ||
                    request.requestEmailSnapshot ||
                    request.requestingUserId ||
                    "No email available"
                  }
                  context={
                    puqi ? `申请权限 · ${request.invite?.humanRole === "viewer" ? "只读" : "成员"}` : request.invite
                      ? `${request.invite.allowedJoinTypes} join invite${request.invite.humanRole ? ` • default role ${request.invite.humanRole}` : ""}`
                      : "Invite metadata unavailable"
                  }
                  detail={`${puqi ? "提交于" : "Submitted"} ${new Date(request.createdAt).toLocaleString()}`}
                  approveLabel={puqi ? "通过" : "Approve human"}
                  rejectLabel={puqi ? "拒绝" : "Reject human"}
                  disabled={joinRequestActionPending}
                  onApprove={() => approveJoinRequestMutation.mutate(request.id)}
                  onReject={() => rejectJoinRequestMutation.mutate(request.id)}
                />
              ))}
            </div>
          </div>
        ) : null}

        {!managerWithoutRoster && <div className="max-w-full overflow-x-auto">
          <table className="w-full min-w-(--sz-44rem) text-left text-sm">
            <thead>
              <tr className="border-b border-border text-muted-foreground">
                <th className="px-3 py-2 font-medium">{puqi ? "姓名" : "Name"}</th>
                <th className="px-3 py-2 font-medium">{puqi ? "邮箱" : "Email"}</th>
                <th className="px-3 py-2 font-medium">{puqi ? "权限" : "Role"}</th>
                <th className="px-3 py-2 font-medium">{puqi ? "状态" : "Status"}</th>
                <th className="px-3 py-2 text-right font-medium">{puqi ? "操作" : "Action"}</th>
              </tr>
            </thead>
            <tbody>
              {members.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-3 py-8 text-muted-foreground">
                    {puqi ? "暂无成员。" : "No user memberships found for this organization yet."}
                  </td>
                </tr>
              ) : members.map((member) => {
                const removalReason = member.removal?.reason ?? null;
                const canArchive = member.removal?.canArchive ?? true;
                const displayName = memberDisplayName(member);
                return (
                  <tr key={member.id} className="border-b border-border last:border-b-0">
                    <td className="px-3 py-3">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <Avatar size="sm">
                          {member.user?.image ? <AvatarImage src={member.user.image} alt={displayName} /> : null}
                          <AvatarFallback>{memberInitials(member)}</AvatarFallback>
                        </Avatar>
                        <span className="truncate font-medium">{displayName}</span>
                      </div>
                    </td>
                    <td className="px-3 py-3 text-muted-foreground">
                      {member.user?.email || member.principalId}
                    </td>
                    <td className="px-3 py-3">
                      {member.membershipRole
                        ? (puqi ? puqiRoles : HUMAN_COMPANY_MEMBERSHIP_ROLE_LABELS)[member.membershipRole]
                        : puqi ? "未设置" : "Unset"}
                    </td>
                    <td className="px-3 py-3">
                      <Badge variant={member.status === "active" ? "secondary" : member.status === "suspended" ? "destructive" : "outline"}>
                        {puqi ? puqiStatuses[member.status] : member.status.replace("_", " ")}
                      </Badge>
                    </td>
                    <td className="px-3 py-3 text-right">
                      {puqi && (!access?.canManageMembers || !isManager || member.principalId === session?.user.id ||
                        (member.membershipRole !== "operator" && member.membershipRole !== "viewer")) ? "—" :
                      <div className="flex justify-end gap-2">
                        <Button size="sm" variant="outline" onClick={() => setEditingMemberId(member.id)}>
                          {puqi ? "编辑" : "Edit"}
                        </Button>
                        <span
                          className="inline-flex"
                          title={!canArchive ? removalReason ?? undefined : undefined}
                        >
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => setRemovingMemberId(member.id)}
                            disabled={!canArchive}
                            title={!canArchive ? removalReason ?? undefined : undefined}
                          >
                            <Trash2 className="mr-1 h-3.5 w-3.5" />
                            {puqi ? "移除" : "Remove"}
                          </Button>
                        </span>
                      </div>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>}
      </section>

      <Dialog open={!!editingMember} onOpenChange={(open) => !open && setEditingMemberId(null)}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{puqi ? "编辑成员" : "Edit member"}</DialogTitle>
            <DialogDescription>
              {puqi ? memberDisplayName(editingMember) : `Update organization role and membership status for ${editingMember?.user?.name || editingMember?.user?.email || editingMember?.principalId}.`}
            </DialogDescription>
          </DialogHeader>
          {editingMember && (
            <div className="space-y-5">
              <div className="grid gap-4 md:grid-cols-2">
                <label className="space-y-2 text-sm">
                  <span className="font-medium">{puqi ? "公司权限" : "Organization role"}</span>
                  <select
                    className="w-full rounded-md border border-border bg-background px-3 py-2"
                    value={draftRole ?? ""}
                    onChange={(event) =>
                      setDraftRole((event.target.value || null) as CompanyMember["membershipRole"])
                    }
                  >
                    {!puqi && <option value="">Unset</option>}
                    {Object.entries(puqi ? { operator: puqiRoles.operator, viewer: puqiRoles.viewer } : HUMAN_COMPANY_MEMBERSHIP_ROLE_LABELS).map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="space-y-2 text-sm">
                  <span className="font-medium">{puqi ? "成员状态" : "Membership status"}</span>
                  <select
                    className="w-full rounded-md border border-border bg-background px-3 py-2"
                    value={draftStatus}
                    onChange={(event) =>
                      setDraftStatus(event.target.value as EditableMemberStatus)
                    }
                  >
                    <option value="active">{puqi ? "正常" : "Active"}</option>
                    <option value="pending">{puqi ? "待处理" : "Pending"}</option>
                    <option value="suspended">{puqi ? "已暂停" : "Suspended"}</option>
                  </select>
                </label>
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditingMemberId(null)}>
              {puqi ? "取消" : "Cancel"}
            </Button>
            <Button
              onClick={() => {
                if (!editingMember) return;
                updateMemberMutation.mutate({
                  memberId: editingMember.id,
                  membershipRole: draftRole,
                  status: draftStatus,
                });
              }}
              disabled={updateMemberMutation.isPending}
            >
              {puqi ? (updateMemberMutation.isPending ? "正在保存…" : "保存") : updateMemberMutation.isPending ? "Saving…" : "Save member"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!removingMember} onOpenChange={(open) => !open && setRemovingMemberId(null)}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>{puqi ? "移除成员" : "Remove member"}</DialogTitle>
            <DialogDescription>
              {puqi ? "移除后，此人将无法再进入这家公司。请确认未完成任务的交接安排。"
                : `Archive ${memberDisplayName(removingMember)} and move active assignments before hiding this user from assignment fields.`}
            </DialogDescription>
          </DialogHeader>
          {removingMember && (
            <div className="space-y-5">
              <div className="rounded-lg border border-border px-3 py-3">
                <div className="text-sm font-medium">{memberDisplayName(removingMember)}</div>
                <div className="text-sm text-muted-foreground">{removingMember.user?.email || removingMember.principalId}</div>
                <div className="mt-2 text-sm text-muted-foreground">
                  {puqi ? (assignedIssuesQuery.isLoading ? "正在检查任务…" : `未完成任务 ${assignedIssues.length} 项`) : assignedIssuesQuery.isLoading
                    ? "Checking assigned tasks..."
                    : `${assignedIssues.length} open assigned task${assignedIssues.length === 1 ? "" : "s"}`}
                </div>
              </div>

              {assignedIssues.length > 0 ? (
                <div className="space-y-2">
                  <div className="text-sm font-medium">{puqi ? "任务交接" : "Task reassignment"}</div>
                  <select
                    className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm"
                    value={reassignmentTarget}
                    onChange={(event) => setReassignmentTarget(event.target.value)}
                  >
                    <option value="__unassigned">{puqi ? "暂不分配" : "Leave unassigned"}</option>
                    {activeReassignmentUsers.length > 0 ? (
                      <optgroup label={puqi ? "成员" : "Humans"}>
                        {activeReassignmentUsers.map((member) => (
                          <option key={member.id} value={`user:${member.principalId}`}>
                            {memberDisplayName(member)}
                          </option>
                        ))}
                      </optgroup>
                    ) : null}
                    {activeReassignmentAgents.length > 0 ? (
                      <optgroup label={puqi ? "AI 替身" : "Agents"}>
                        {activeReassignmentAgents.map((agent) => (
                          <option key={agent.id} value={`agent:${agent.id}`}>
                            {agent.name} ({agent.role})
                          </option>
                        ))}
                      </optgroup>
                    ) : null}
                  </select>
                  <div className="max-h-36 overflow-auto rounded-lg border border-border">
                    {assignedIssues.slice(0, 6).map((issue) => (
                      <div key={issue.id} className="border-b border-border px-3 py-2 text-sm last:border-b-0">
                        <div className="font-medium">{issue.identifier ?? issue.id.slice(0, 8)}</div>
                        <div className="truncate text-muted-foreground">{issue.title}</div>
                      </div>
                    ))}
                    {assignedIssues.length > 6 ? (
                      <div className="px-3 py-2 text-sm text-muted-foreground">
                        {assignedIssues.length - 6} more task{assignedIssues.length - 6 === 1 ? "" : "s"}
                      </div>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setRemovingMemberId(null)}>
              {puqi ? "取消" : "Cancel"}
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                if (!removingMember) return;
                archiveMemberMutation.mutate({
                  memberId: removingMember.id,
                  target: reassignmentTarget,
                });
              }}
              disabled={archiveMemberMutation.isPending || assignedIssuesQuery.isLoading}
            >
              {puqi ? (archiveMemberMutation.isPending ? "正在移除…" : "移除成员") : archiveMemberMutation.isPending ? "Removing..." : "Remove member"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
        </TabsContent>
        {!hideInvitesTab && (
          <TabsContent value="invites" className="min-w-0 max-w-full">
            <InvitesSection
              key={`${selectedCompanyId}:${puqi ? session?.session?.id : "legacy"}`}
              puqiAccount={puqi ? personalAccount : null}
              canApprove={canApprove}
            />
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
}

export function CompanyAccessLegacyRoute() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { slots, isLoading, errorMessage } = usePluginSlots({
    slotTypes: ["companySettingsPage"],
    companyId: selectedCompanyId,
    enabled: !!selectedCompanyId,
  });

  useEffect(() => {
    setBreadcrumbs([
      { label: "Settings", href: "/company/settings" },
      { label: "Access" },
    ]);
  }, [setBreadcrumbs]);

  const permissionsSlot = slots.find((slot) => slot.routePath === "permissions");
  if (permissionsSlot) {
    return <Navigate to="/company/settings/permissions" replace />;
  }

  if (isLoading) {
    return <div className="text-sm text-muted-foreground">Checking for advanced permission extensions...</div>;
  }

  return (
    <div className="max-w-2xl space-y-5">
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <Shield className="h-5 w-5 text-muted-foreground" />
          <h1 className="text-lg font-semibold">Advanced Permissions</h1>
        </div>
        <p className="text-sm text-muted-foreground">
          Advanced access, scoped assignment, and explicit grant controls are provided by installed organization settings extensions.
        </p>
      </div>

      <div className="space-y-4 rounded-xl border border-border px-5 py-5">
        <div className="space-y-2">
          <h2 className="text-sm font-semibold">Advanced permissions unavailable</h2>
          <p className="text-sm text-muted-foreground">
            Core Paperclip keeps enforcing organization boundaries and any existing restrictive policy data, but editing advanced permissions requires an installed extension.
          </p>
          {errorMessage ? (
            <p className="text-sm text-destructive">Plugin extensions unavailable: {errorMessage}</p>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button asChild>
            <Link to="/company/settings/members">Open Members</Link>
          </Button>
          <Button asChild variant="outline">
            <Link to="/company/settings/members?tab=invites">Open Invites</Link>
          </Button>
        </div>
      </div>
    </div>
  );
}

function memberDisplayName(member: CompanyMember | null) {
  if (!member) return "this member";
  return member.user?.name?.trim() || member.user?.email || member.principalId;
}

function memberInitials(member: CompanyMember) {
  const value = memberDisplayName(member).trim();
  const parts = value.split(/\s+/).filter(Boolean);
  if (parts.length > 1) {
    return `${parts[0]?.[0] ?? ""}${parts.at(-1)?.[0] ?? ""}`.toUpperCase();
  }
  return value.slice(0, 2).toUpperCase();
}

function isAssignableAgent(agent: Agent) {
  return agent.status !== "terminated" && agent.status !== "pending_approval";
}

function isEditableMemberStatus(status: CompanyMember["status"]): status is EditableMemberStatus {
  return status === "pending" || status === "active" || status === "suspended";
}

function PendingJoinRequestCard({
  title,
  subtitle,
  context,
  detail,
  detailSecondary,
  approveLabel,
  rejectLabel,
  disabled,
  onApprove,
  onReject,
}: {
  title: string;
  subtitle: string;
  context: string;
  detail: string;
  detailSecondary?: string;
  approveLabel: string;
  rejectLabel: string;
  disabled: boolean;
  onApprove: () => void;
  onReject: () => void;
}) {
  return (
    <div className="py-3">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-2">
          <div>
            <div className="font-medium">{title}</div>
            <div className="text-sm text-muted-foreground">{subtitle}</div>
          </div>
          <div className="text-sm text-muted-foreground">{context}</div>
          <div className="text-sm text-muted-foreground">{detail}</div>
          {detailSecondary ? <div className="text-sm text-muted-foreground">{detailSecondary}</div> : null}
        </div>
        <div className="flex gap-2">
          <Button type="button" variant="outline" onClick={onReject} disabled={disabled}>
            {rejectLabel}
          </Button>
          <Button type="button" onClick={onApprove} disabled={disabled}>
            {approveLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}
