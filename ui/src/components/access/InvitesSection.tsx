import { useEffect, useMemo, useRef, useState } from "react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, Copy } from "lucide-react";
import { accessApi, isPuqiMemberInvite } from "@/api/access";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import { useCompany } from "@/context/CompanyContext";
import { useToast } from "@/context/ToastContext";
import { Link } from "@/lib/router";
import { queryKeys } from "@/lib/queryKeys";
import { copyTextToClipboard } from "@/lib/clipboard";
import { Badge } from "@/components/ui/badge";
import { describeError } from "@/api/errors";
import { PuqiInviteForm } from "./PuqiInviteForm";

const inviteRoleOptions = [
  {
    value: "viewer",
    label: "Viewer",
    description: "Can view organization work and follow along.",
    gets: "View-only organization membership.",
  },
  {
    value: "operator",
    label: "Operator",
    description: "Can edit organization work and invite people.",
    gets: "Full editing and audit access. Cannot approve join requests or manage member permissions.",
  },
  {
    value: "admin",
    label: "Admin",
    description: "Recommended for operators who need to invite people, create agents, and approve joins.",
    gets: "Can create agents, invite users, assign tasks, and approve join requests.",
  },
  {
    value: "owner",
    label: "Owner",
    description: "Full organization access, including membership management.",
    gets: "Everything in Admin, plus managing members.",
  },
] as const;

const INVITE_HISTORY_PAGE_SIZE = 5;

function isInviteHistoryRow(value: unknown): value is Awaited<ReturnType<typeof accessApi.listInvites>>["invites"][number] {
  if (!value || typeof value !== "object") return false;
  return "id" in value && "state" in value && "createdAt" in value;
}

function LegacyInviteForm({ companyId, onCreated }: { companyId: string; onCreated: () => Promise<void> }) {
  const { pushToast } = useToast();
  const [humanRole, setHumanRole] = useState<"owner" | "admin" | "operator" | "viewer">("operator");
  const [latestInviteUrl, setLatestInviteUrl] = useState<string | null>(null);
  const [latestInviteCopied, setLatestInviteCopied] = useState(false);
  const latestInviteInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!latestInviteCopied) return;
    const timeout = window.setTimeout(() => {
      setLatestInviteCopied(false);
    }, 1600);
    return () => window.clearTimeout(timeout);
  }, [latestInviteCopied]);

  function selectLatestInviteUrl() {
    latestInviteInputRef.current?.focus();
    latestInviteInputRef.current?.select();
  }

  async function copyText(text: string, unavailableBody: string, afterFallback?: () => void) {
    try {
      await copyTextToClipboard(text);
      return true;
    } catch {
      afterFallback?.();
    }
    pushToast({
      title: "Clipboard unavailable",
      body: unavailableBody,
      tone: "warn",
    });
    return false;
  }

  async function copyInviteUrl(url: string) {
    return copyText(url, "The invite URL is selected. Copy it manually from the field.", selectLatestInviteUrl);
  }

  const createInviteMutation = useMutation({
    mutationFn: () =>
      accessApi.createCompanyInvite(companyId, {
        allowedJoinTypes: "human",
        humanRole,
        agentMessage: null,
      }),
    onSuccess: async (invite) => {
      setLatestInviteUrl(invite.inviteUrl);
      setLatestInviteCopied(false);
      const copied = await copyText(invite.inviteUrl, "Copy the invite URL manually from the field below.");

      await onCreated();
      pushToast({
        title: "Invite created",
        body: copied ? "Invite ready below and copied to clipboard." : "Invite ready below.",
        tone: "success",
      });
    },
    onError: (error) => {
      pushToast({
        title: "Failed to create invite",
        body: describeError(error).body,
        tone: "error",
      });
    },
  });

  return (
    <>
      <p className="max-w-3xl text-sm text-muted-foreground">
        Invite people to request access to this organization. New invite links are copied to your clipboard when they are
        generated.
      </p>

      <section className="space-y-4 rounded-xl border border-border p-5">
        <div className="space-y-1">
          <h2 className="text-sm font-semibold">Invite a person</h2>
          <p className="text-sm text-muted-foreground">
            Generate a human invite link and choose the default access it should request.
          </p>
        </div>

        <fieldset className="space-y-3">
          <legend className="text-sm font-medium">Choose a role</legend>
          <div className="rounded-xl border border-border">
            {inviteRoleOptions.map((option, index) => {
              const checked = humanRole === option.value;
              return (
                <label
                  key={option.value}
                  className={`flex cursor-pointer gap-3 px-4 py-4 ${index > 0 ? "border-t border-border" : ""}`}
                >
                  <input
                    type="radio"
                    name="invite-role"
                    value={option.value}
                    checked={checked}
                    onChange={() => setHumanRole(option.value)}
                    className="mt-1 h-4 w-4 border-border text-foreground"
                  />
                  <span className="min-w-0 space-y-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium">{option.label}</span>
                      {option.value === "operator" ? (
                        <Badge variant="outline" className="border-border text-muted-foreground">
                          Default
                        </Badge>
                      ) : null}
                    </span>
                    <span className="block max-w-2xl text-sm text-muted-foreground">{option.description}</span>
                    <span className="block text-sm text-foreground">{option.gets}</span>
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>

        <div className="rounded-lg border border-border px-4 py-3 text-sm text-muted-foreground">
          Each invite link is single-use. Human invitees get the selected role immediately after sign-in; agent invites still create a join request for approval.
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={() => createInviteMutation.mutate()} disabled={createInviteMutation.isPending}>
            {createInviteMutation.isPending ? "Creating…" : "Create invite"}
          </Button>
          <span className="text-sm text-muted-foreground">Invite history below keeps the audit trail.</span>
        </div>

        {latestInviteUrl ? (
          <div className="space-y-3 rounded-lg border border-border px-4 py-4">
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-3">
                <div className="text-sm font-medium">Latest invite link</div>
                {latestInviteCopied ? (
                  <div className="inline-flex items-center gap-1 text-xs font-medium text-foreground">
                    <Check className="h-3.5 w-3.5" />
                    Copied
                  </div>
                ) : null}
              </div>
              <div className="text-sm text-muted-foreground">
                This URL includes the current Paperclip domain returned by the server.
              </div>
            </div>
            <label className="block space-y-1">
              <span className="sr-only">Latest invite URL</span>
              <input
                ref={latestInviteInputRef}
                readOnly
                value={latestInviteUrl}
                onFocus={(event) => event.currentTarget.select()}
                onClick={(event) => event.currentTarget.select()}
                className="w-full rounded-md border border-border bg-muted/60 px-3 py-2 text-sm text-foreground outline-none transition-colors selection:bg-primary selection:text-primary-foreground focus:border-ring"
                aria-label="Latest invite URL"
              />
            </label>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={async () => {
                  const copied = await copyInviteUrl(latestInviteUrl);
                  setLatestInviteCopied(copied);
                }}
              >
                <Copy className="h-4 w-4" />
                Copy link
              </Button>
            </div>
          </div>
        ) : null}
      </section>
    </>
  );
}

/** The Invites tab of the Members page (extracted from the former standalone Invites page). */
export function InvitesSection({ puqiAccount, canApprove }: { puqiAccount: string | null; canApprove: boolean }) {
  const puqi = !!puqiAccount;
  const { selectedCompanyId } = useCompany();
  const { pushToast } = useToast();
  const queryClient = useQueryClient();
  const inviteHistoryQueryKey = queryKeys.access.invites(selectedCompanyId ?? "", "all", INVITE_HISTORY_PAGE_SIZE);
  const invitesQuery = useInfiniteQuery({
    queryKey: puqi ? [...inviteHistoryQueryKey, puqiAccount] : inviteHistoryQueryKey,
    queryFn: ({ pageParam, signal }) =>
      accessApi.listInvites(selectedCompanyId!, {
        limit: INVITE_HISTORY_PAGE_SIZE,
        offset: pageParam,
      }, puqi ? { signal, fresh: true, cache: "no-store" } : undefined),
    enabled: !!selectedCompanyId,
    refetchOnMount: puqi ? "always" : true,
    initialPageParam: 0,
    getNextPageParam: (lastPage) => lastPage.nextOffset ?? undefined,
  });
  const invitesView = useQueryView(invitesQuery);
  const inviteHistory = useMemo(
    () => invitesQuery.data?.pages.flatMap((page) => {
      if (!Array.isArray(page?.invites)) return [];
      // Puqi strips private defaults from history. A legacy human link can
      // carry the same role, but still includes its generic defaults.
      return page.invites.filter((invite) => isInviteHistoryRow(invite) &&
        (!puqi || (invite.companyId === selectedCompanyId && invite.defaultsPayload == null && isPuqiMemberInvite(invite))));
    }) ?? [],
    [invitesQuery.data?.pages, puqi, selectedCompanyId],
  );

  const refreshHistory = () => queryClient.invalidateQueries({ queryKey: inviteHistoryQueryKey });
  const revokeMutation = useMutation({
    mutationFn: (inviteId: string) => accessApi.revokeInvite(inviteId),
    onSuccess: async () => {
      await refreshHistory();
      pushToast({ title: puqi ? "已撤销邀请" : "Invite revoked", tone: "success" });
    },
    onError: (error) => {
      pushToast({
        title: puqi ? "无法撤销邀请" : "Failed to revoke invite",
        body: puqi ? "请刷新邀请记录，确认链接仍然有效。" : describeError(error).body,
        tone: "error",
      });
    },
  });

  if (!selectedCompanyId) {
    return <div className="text-sm text-muted-foreground">Select an organization to manage invites.</div>;
  }

  if (invitesQuery.isLoading || invitesView.kind === "reconnecting" || (puqi && !invitesQuery.isFetchedAfterMount)) {
    return <div className="text-sm text-muted-foreground">{puqi ? "正在读取邀请…" : "Loading invites…"}</div>;
  }

  if (invitesView.kind === "error" || (puqi && invitesQuery.isError)) {
    if (invitesView.errorKind === "forbidden") {
      return <div className="text-sm text-destructive">{puqi ? "你没有管理这家公司邀请的权限。" : "You do not have permission to manage organization invites."}</div>;
    }
    if (puqi) {
      return (
        <div className="space-y-3 text-sm">
          <p role="alert">无法读取邀请，请确认网络和公司权限。</p>
          <Button variant="outline" onClick={invitesView.retry} disabled={invitesView.isFetching}>重试</Button>
        </div>
      );
    }
    return (
      <QueryErrorState
        size="page"
        error={invitesQuery.error}
        action="load invites"
        onRetry={invitesView.retry}
        retrying={invitesView.isFetching}
      />
    );
  }

  return (
    <div className="max-w-6xl space-y-8">
      {puqi ? (
        <PuqiInviteForm
          companyId={selectedCompanyId}
          onCreated={() => { void refreshHistory(); }}
          revokedId={revokeMutation.isSuccess ? revokeMutation.variables : undefined}
        />
      ) : (
        <LegacyInviteForm companyId={selectedCompanyId} onCreated={refreshHistory} />
      )}
      <section className="rounded-xl border border-border">
        <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
          <div className="space-y-1">
            <h2 className="text-sm font-semibold">{puqi ? "邀请记录" : "Invite history"}</h2>
            <p className="text-sm text-muted-foreground">
              {puqi ? "每个链接仅可使用一次。尚未使用的邀请可以撤销。"
                : "Review invite status, audience, inviter, and any linked join request."}
            </p>
          </div>
          {(!puqi || canApprove) && (
            <Link to={puqi ? "/company/settings/members" : "/inbox/requests"} className="text-sm underline underline-offset-4">
              {puqi ? "查看加入申请" : "Open join request queue"}
            </Link>
          )}
        </div>

        {inviteHistory.length === 0 ? (
          <div className="border-t border-border px-5 py-8 text-sm text-muted-foreground">
            {puqi ? "暂无成员邀请记录。" : "No invites have been created for this organization yet."}
          </div>
        ) : (
          <div className="border-t border-border">
            <div className="overflow-x-auto">
              <table className="min-w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-border">
                    <th className="px-5 py-3 font-medium text-muted-foreground">{puqi ? "状态" : "State"}</th>
                    <th className="px-5 py-3 font-medium text-muted-foreground">{puqi ? "权限" : "For"}</th>
                    <th className="px-5 py-3 font-medium text-muted-foreground">{puqi ? "邀请人" : "Invited by"}</th>
                    <th className="px-5 py-3 font-medium text-muted-foreground">{puqi ? "创建时间" : "Created"}</th>
                    {!puqi && <th className="px-5 py-3 font-medium text-muted-foreground">Join request</th>}
                    <th className="px-5 py-3 text-right font-medium text-muted-foreground">{puqi ? "操作" : "Action"}</th>
                  </tr>
                </thead>
                <tbody>
                  {inviteHistory.map((invite) => (
                    <tr key={invite.id} className="border-b border-border last:border-b-0">
                      <td className="px-5 py-3 align-top">
                        <Badge variant="outline" className="border-border text-muted-foreground">
                          {puqi ? puqiInviteStates[invite.state] : formatInviteState(invite.state)}
                        </Badge>
                      </td>
                      <td className="px-5 py-3 align-top">{puqi ? (invite.humanRole === "viewer" ? "只读" : "成员") : formatInviteAudience(invite)}</td>
                      <td className="px-5 py-3 align-top">
                        <div>{invite.invitedByUser?.name || invite.invitedByUser?.email || (puqi ? "—" : "Unknown inviter")}</div>
                        {invite.invitedByUser?.email && invite.invitedByUser.name ? (
                          <div className="text-xs text-muted-foreground">{invite.invitedByUser.email}</div>
                        ) : null}
                      </td>
                      <td className="px-5 py-3 align-top text-muted-foreground">
                        {new Date(invite.createdAt).toLocaleString()}
                      </td>
                      {!puqi && <td className="px-5 py-3 align-top">
                        {invite.relatedJoinRequestId ? (
                          <Link to="/inbox/requests" className="underline underline-offset-4">
                            Review request
                          </Link>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </td>}
                      <td className="px-5 py-3 text-right align-top">
                        {invite.state === "active" ? (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => revokeMutation.mutate(invite.id)}
                            disabled={revokeMutation.isPending}
                          >
                            {puqi ? "撤销" : "Revoke"}
                          </Button>
                        ) : (
                          <span className="text-xs text-muted-foreground">{puqi ? "—" : "Inactive"}</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
        {invitesQuery.hasNextPage && (
          <div className="flex justify-center border-t border-border px-5 py-4">
            <Button
              type="button"
              variant="outline"
              onClick={() => invitesQuery.fetchNextPage()}
              disabled={invitesQuery.isFetchingNextPage}
            >
              {puqi ? (invitesQuery.isFetchingNextPage ? "加载中…" : "查看更多")
                : invitesQuery.isFetchingNextPage ? "Loading more…" : "View more"}
            </Button>
          </div>
        )}
      </section>
    </div>
  );
}

const puqiInviteStates = { active: "待使用", accepted: "已使用", expired: "已过期", revoked: "已撤销" };

function formatInviteState(state: "active" | "accepted" | "expired" | "revoked") {
  return state.charAt(0).toUpperCase() + state.slice(1);
}

function formatInviteAudience(invite: Awaited<ReturnType<typeof accessApi.listInvites>>["invites"][number]) {
  if (invite.allowedJoinTypes === "agent") return "Agent";
  if (invite.allowedJoinTypes === "both") return invite.humanRole ? `Human or agent · ${invite.humanRole}` : "Human or agent";
  return invite.humanRole ?? "Human";
}
