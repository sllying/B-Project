import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { quotePermissionSchema, type Quote, type QuoteCommand, type QuotePermission } from "@paperclipai/shared";
import { accessApi } from "@/api/access";
import { toDateTimeLocalValue } from "@/components/issue-properties/helpers";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/select";
import { quoteQueryOptions } from "@/hooks/useQuotes";
import { buildCompanyUserLabelMap } from "@/lib/company-members";
import { formatDateTime } from "@/lib/utils";

const permissionNames: Record<QuotePermission, string> = {
  read: "查看", price: "核价及查看成本", decide: "签收与退回", supplement: "补件",
  quantity: "改量", export: "导出底稿", finalize: "整单验收",
};

export function QuoteGrants({ quote, userId, pending, onCommand, onCancel, onDismissError }: {
  quote: Quote;
  userId: string;
  pending: boolean;
  onCommand: (command: QuoteCommand) => Promise<boolean>;
  onCancel: () => void;
  onDismissError: () => void;
}) {
  const members = useQuery({
    ...quoteQueryOptions,
    queryKey: ["quotes", quote.companyId, userId, "directory"],
    queryFn: ({ signal }) => accessApi.listUserDirectory(quote.companyId, { signal, fresh: true, cache: "no-store" }),
  });
  const [target, setTarget] = useState("");
  const [validation, setValidation] = useState("");
  const [revoking, setRevoking] = useState("");
  const users = members.isError ? [] : members.data?.users ?? [];
  const labels = buildCompanyUserLabelMap(users);
  const candidates = users.filter(member => member.principalId !== userId && member.status === "active"
    && member.user?.id === member.principalId && ["admin", "operator", "member", "viewer"].includes(member.membershipRole ?? ""));
  const recipient = candidates.find(member => member.principalId === target);
  const grants = quote.grants ?? [];
  const existing = grants.find(grant => grant.userId === target);

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!recipient) return;
    const data = new FormData(event.currentTarget);
    const expiry = new Date(String(data.get("expiresAt")));
    if (!(expiry.getTime() > Date.now())) {
      setValidation("请选择晚于当前时间的到期时间。");
      return;
    }
    const permissions = quotePermissionSchema.options.filter(permission =>
      permission === "read" || (recipient.membershipRole !== "viewer" && data.has(permission)));
    setValidation("");
    void onCommand({ action: "grant", userId: target, permissions, expiresAt: expiry.toISOString() });
  }

  return (
    <section aria-label="单据授权" className="flex flex-col gap-3 rounded-lg border p-4 text-sm">
      <h2 className="font-medium">单据授权</h2>
      <p className="text-muted-foreground">授权仅适用于本单，仍须具备关联任务权限。保存会替换该成员原有授权。公司所有者按成员身份办理。</p>
      {members.isError && <p role="alert" className="text-destructive">无法读取公司成员。
        <Button size="sm" variant="link" onClick={() => void members.refetch()}>重试</Button></p>}
      {grants.length > 0 && <ul className="divide-y divide-border">
        {grants.map(grant => (
          <li key={grant.userId} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <div className="flex min-w-0 flex-col gap-1">
              <span className="break-all font-medium">{labels.get(grant.userId) ?? grant.userId}</span>
              <span>{grant.permissions.map(permission => permissionNames[permission]).join("、")}</span>
              <span className="text-xs text-muted-foreground">
                {grant.expiresAt && Date.parse(grant.expiresAt) > Date.now() ? "到期时间 " : "已过期 "}
                {grant.expiresAt && formatDateTime(grant.expiresAt)}
              </span>
            </div>
            {revoking === grant.userId
              ? <div className="flex items-center gap-2">
                <Button size="sm" variant="ghost" disabled={pending} onClick={() => {
                  onDismissError();
                  setRevoking("");
                }}>取消</Button>
                <Button size="sm" variant="destructive" disabled={pending} onClick={() => void onCommand({
                  action: "grant", userId: grant.userId, permissions: [], expiresAt: null,
                })}>确认撤销</Button>
              </div>
              : <Button size="sm" variant="outline" disabled={pending} onClick={() => {
                onDismissError();
                setRevoking(grant.userId);
              }}>撤销授权</Button>}
          </li>
        ))}
      </ul>}
      <form className="flex flex-col gap-3" autoComplete="off" onSubmit={save}>
        <fieldset disabled={pending || !!revoking} className="grid min-w-0 gap-3 md:grid-cols-2">
          <label className="grid min-w-0 gap-1">
            公司成员
            <NativeSelect className="min-w-0 text-base md:text-sm" required value={target} onChange={event => {
              onDismissError();
              setTarget(event.target.value);
              setValidation("");
            }}>
              <option value="">{members.isPending ? "正在读取成员…" : candidates.length ? "选择成员以新增或修改授权" : "暂无可授权成员"}</option>
              {candidates.map(member => (
                <option key={member.principalId} value={member.principalId}>
                  {labels.get(member.principalId)} {member.user?.name && member.user.email}
                </option>
              ))}
            </NativeSelect>
          </label>
          {recipient && <label key={target} className="grid min-w-0 gap-1">
            到期时间（本地时间）
            <Input required type="datetime-local" name="expiresAt" defaultValue={toDateTimeLocalValue(existing?.expiresAt)} />
          </label>}
          {recipient && <div key={`permissions-${target}`} className="flex flex-wrap gap-3 md:col-span-2">
            {quotePermissionSchema.options.map(permission => (
              <label key={permission} className="flex items-center gap-2">
                <Checkbox name={permission} disabled={pending || !!revoking || permission === "read" || recipient.membershipRole === "viewer"}
                  defaultChecked={permission === "read" || (recipient.membershipRole !== "viewer" && existing?.permissions.includes(permission))} />
                {permissionNames[permission]}
              </label>
            ))}
          </div>}
        </fieldset>
        {validation && <p role="alert" className="text-destructive">{validation}</p>}
        <div className="flex items-center justify-between gap-2">
          <Button type="button" variant="ghost" disabled={pending} onClick={onCancel}>取消</Button>
          <Button type="submit" disabled={pending || !recipient || !!revoking}>{existing ? "替换授权" : "添加授权"}</Button>
        </div>
      </form>
    </section>
  );
}
