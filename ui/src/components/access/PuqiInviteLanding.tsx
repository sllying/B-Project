import type { JoinRequest } from "@paperclipai/shared";
import { isPuqiMemberInvite, type InviteSummary } from "@/api/access";
import { PaperclipLockup } from "@/components/PaperclipLockup";
import { Button } from "@/components/ui/button";
import { useSignOut } from "@/hooks/useSignOut";
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy";
import { Link, useNavigate } from "@/lib/router";

type Props = {
  token: string;
  invite?: InviteSummary;
  inviteError: unknown;
  account?: { email?: string | null };
  checkingAccess: boolean;
  accessFailed: boolean;
  isMember: boolean;
  onOpenCompany: () => void;
  onRetry: () => void;
  onAccept: () => void;
  accepting: boolean;
  acceptError: unknown;
  status: JoinRequest["status"] | null;
};

function errorStatus(error: unknown) {
  return error && typeof error === "object" && "status" in error ? error.status : null;
}

function inviteErrorMessage(error: unknown) {
  switch (errorStatus(error)) {
    case 401: return "登录已过期，请重新登录。";
    case 403: return "当前账号无法使用此邀请。请切换到收到邀请的邮箱。";
    case 404:
    case 410: return "链接已失效、已撤销或已使用。请联系邀请人确认。";
    case 409: return "已有申请或邀请状态已变更，请联系公司管理员确认。";
    case 429: return "尝试次数较多，请稍后再试。";
    default: return "暂时无法确认加入结果，请检查网络或联系邀请人。";
  }
}

export function PuqiInviteLanding({
  token, invite, inviteError, account, checkingAccess, accessFailed, isMember, onOpenCompany,
  onRetry, onAccept, accepting, acceptError, status,
}: Props) {
  const navigate = useNavigate();
  const authPath = `/auth?next=${encodeURIComponent(`/invite/${encodeURIComponent(token)}`)}`;
  const signOut = useSignOut({ onSignedOut: () => navigate(authPath, { replace: true }) });
  const unavailable = [404, 410].includes(Number(errorStatus(inviteError))) ||
    (!inviteError && (!invite?.companyId || !isPuqiMemberInvite(invite)));
  const company = invite?.companyName?.trim() || "这家公司";
  const busy = accepting || signOut.isPending;

  function content() {
    if (status === "pending_approval" || (account && !unavailable && invite?.joinRequestStatus === "pending_approval")) {
      return (
        <>
          <h1 className="text-xl font-semibold">加入申请已提交</h1>
          <p role="status">请等待{company}的管理员审批。通过后可从首页进入公司。</p>
          <Button asChild><Link to="/">返回首页</Link></Button>
        </>
      );
    }
    if (unavailable || status === "rejected" || invite?.joinRequestStatus === "rejected") {
      return (
        <>
          <h1 className="text-xl font-semibold">邀请不可用</h1>
          <p role="alert">链接可能已过期、已撤销或已使用。请联系邀请人确认。</p>
          <Button asChild variant="outline"><Link to="/">返回首页</Link></Button>
        </>
      );
    }
    if (inviteError || accessFailed) {
      return (
        <>
          <p role="alert">暂时无法读取邀请或公司权限，请重试。</p>
          <Button onClick={onRetry} variant="outline">重试</Button>
        </>
      );
    }
    if (checkingAccess || !invite) return <p role="status">正在确认公司权限…</p>;
    const joined = !!account && (isMember || status === "approved");
    return (
      <>
        {joined ? <h1 className="text-xl font-semibold">你已加入{company}</h1> : (
          <>
            <div className="space-y-2">
              <h1 className="text-xl font-semibold">加入{company}</h1>
              <p className="text-muted-foreground">
                {invite.invitedByUserName || "公司管理员"}邀请你以{invite.humanRole === "viewer" ? "只读" : "成员"}身份加入。
              </p>
            </div>
            <p>此链接仅限收到邀请的邮箱使用一次。{!account && "登录或注册后将返回此处确认。"}</p>
          </>
        )}
        {!account ? (
          <Button asChild><Link to={authPath}>登录或注册</Link></Button>
        ) : (
          <>
            <p className="rounded-lg bg-muted px-4 py-3">
              <span className="block text-xs text-muted-foreground">当前账号</span>
              <span className="font-medium">{account.email}</span>
            </p>
            {acceptError && <p role="alert" className="text-destructive">{inviteErrorMessage(acceptError)}</p>}
            {signOut.isError && <p role="alert" className="text-destructive">退出失败，请重试。</p>}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button variant="ghost" disabled={busy} onClick={() => signOut.mutate()}>切换账号</Button>
              {joined ? (
                <Button disabled={busy} onClick={onOpenCompany}>进入公司</Button>
              ) : (
                <Button disabled={busy || !account.email} onClick={onAccept}>{accepting ? "正在提交…" : "确认加入"}</Button>
              )}
            </div>
          </>
        )}
      </>
    );
  }

  return (
    <main className="flex min-h-dvh items-center justify-center bg-background px-6 py-12">
      <section className={`${ANALYTICS_NO_CAPTURE_CLASS} flex w-full max-w-sm flex-col gap-5 wrap-anywhere text-sm leading-6`}>
        <PaperclipLockup className="h-5 w-auto self-start" title="B-Project" />
        {content()}
      </section>
    </main>
  );
}
