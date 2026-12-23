import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate as useAbsoluteNavigate } from "react-router-dom";
import type { BoardBootstrap, BoardBootstrapSession } from "@paperclipai/shared";
import { companyListQueryOptions } from "@/api/companies-query";
import { useCompany } from "@/context/CompanyContext";
import { useDialog } from "@/context/DialogContext";
import { rememberManualStart } from "@/hooks/useAgentlessOnboardingAutoOpen";
import { useSignOut } from "@/hooks/useSignOut";
import { normalizeCompanyPrefix } from "@/lib/company-routes";
import { isOnboardingPath } from "@/lib/onboarding-route";
import { queryKeys } from "@/lib/queryKeys";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

export function PuqiSignOut() {
  const { closeOnboarding } = useDialog();
  const signOut = useSignOut({ onSignedOut: closeOnboarding });
  return <div>
    <Button type="button" variant="ghost" disabled={signOut.isPending} onClick={() => signOut.mutate()}>
      {signOut.isPending ? "正在退出…" : "退出登录"}
    </Button>
    {signOut.isError && <p role="alert" className="text-sm text-destructive">退出失败，请重试。</p>}
  </div>;
}

export function PuqiCompanySetup({ session, companyId, granted, invalidName, submit, currentCreator }: {
  session: BoardBootstrapSession;
  companyId?: string;
  granted: BoardBootstrap["boardAccess"] | null;
  invalidName?: string;
  submit: (name: string) => void;
  currentCreator: () => boolean;
}) {
  const client = useQueryClient();
  const { setSelectedCompanyId } = useCompany();
  const { closeOnboarding } = useDialog();
  const { pathname } = useLocation();
  const navigate = useAbsoluteNavigate();
  const [name, setName] = useState(invalidName ?? "");
  const userId = session.user.id;
  // Observe the refresh started by the private wizard. A creation receipt
  // cannot supply either membership or the current company prefix.
  const directory = useQuery({ ...companyListQueryOptions(userId), enabled: false });
  const company = companyId && granted?.companyIds.includes(companyId)
    && directory.isSuccess && directory.fetchStatus === "idle" && !directory.data.unauthorized
    ? directory.data.companies.find(row => row.id === companyId && row.status === "active" && /^[a-z0-9]+$/i.test(row.issuePrefix))
    : undefined;
  useEffect(() => {
    if (!company || !currentCreator()) return;
    const list = client.getQueryState(queryKeys.companies.list(userId));
    if (list?.status !== "success" || list.isInvalidated || list.fetchStatus !== "idle" || list.data !== directory.data) return;
    rememberManualStart(company.id, userId);
    setSelectedCompanyId(company.id, { source: "route_sync" });
    closeOnboarding();
    // As in manual start, the verified directory supplies the destination.
    // Never infer its prefix from the previous route or the board root list.
    navigate(`/${normalizeCompanyPrefix(company.issuePrefix)}/doubles`, { replace: true });
  }, [company, currentCreator, client, directory.data, userId, setSelectedCompanyId, closeOnboarding, navigate]);

  function recheck() {
    if (!currentCreator() || directory.isFetching) return;
    void client.invalidateQueries({ queryKey: [...queryKeys.access.currentBoardAccess, userId], exact: true });
    void client.invalidateQueries({ queryKey: queryKeys.companies.list(userId), exact: true });
  }
  function cancel() {
    if (!granted) return;
    closeOnboarding();
    if (isOnboardingPath(pathname)) navigate("/", { replace: true });
  }

  const description = !companyId ? "创建后即可设置岗位 AI 替身。要加入已有企业，请使用受邀邮箱登录并打开邀请链接。"
    : directory.isFetching ? "正在核对企业列表…"
    : company ? "正在进入企业…" : "尚未确认访问权限，请重新核对，无需再次创建。";
  return <Dialog open onOpenChange={open => { if (!open) cancel(); }}>
    <DialogContent className="max-h-(--sz-calc-18) overflow-y-auto" showCloseButton={false}>
      <div className="flex flex-col gap-2">
        <p className="text-sm font-medium text-muted-foreground">B-Project</p>
        <DialogTitle className="text-xl">{companyId ? "企业已创建" : "新建企业"}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
        {session.user.email && <p className="break-all text-sm">当前账号 {session.user.email}</p>}
      </div>
      <form className="flex flex-col gap-5" onSubmit={event => {
        event.preventDefault();
        if (companyId) recheck();
        else if (name.trim()) submit(name.trim());
      }}>
        {!companyId && <div className="flex flex-col gap-2">
          <Label htmlFor="onboarding-company-name">企业名称</Label>
          <Input id="onboarding-company-name" autoFocus autoComplete="organization" value={name}
            placeholder="请输入企业名称" onChange={event => setName(event.target.value)} />
          {invalidName && invalidName === name.trim() &&
            <p className="text-sm text-destructive" role="alert">请检查企业名称后再提交。</p>}
        </div>}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <PuqiSignOut />
          <div className="flex items-center gap-2">
            {granted && <Button type="button" variant="outline" onClick={cancel}>取消</Button>}
            <Button type="submit" disabled={companyId ? directory.isFetching : !name.trim()}>
              {companyId ? "重新核对" : "创建企业"}
            </Button>
          </div>
        </div>
      </form>
    </DialogContent>
  </Dialog>;
}
