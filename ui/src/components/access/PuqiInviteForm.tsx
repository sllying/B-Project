import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, Mail } from "lucide-react";
import { accessApi } from "@/api/access";
import type { HealthStatus } from "@/api/health";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy";
import { copyTextToClipboard } from "@/lib/clipboard";
import { queryKeys } from "@/lib/queryKeys";

const roles = [
  { value: "operator", label: "成员", detail: "参与协作，编辑工作内容" },
  { value: "viewer", label: "只读", detail: "查看有权访问的内容" },
] as const;

type Role = typeof roles[number]["value"];

function mailLink(email: string, url: string) {
  const to = encodeURIComponent(email).replace("%40", "@");
  const subject = encodeURIComponent("邀请你加入 B-Project 工作区");
  const body = encodeURIComponent(`请用收到这封邮件的邮箱登录或注册 B-Project，然后确认加入公司。\r\n\r\n${url}\r\n\r\n此链接仅限本人使用，请勿转发。`);
  return `mailto:${to}?subject=${subject}&body=${body}`;
}

export function PuqiInviteForm({ companyId, onCreated, revokedId }: {
  companyId: string;
  onCreated: () => void;
  revokedId?: string;
}) {
  const client = useQueryClient();
  const linkField = useRef<HTMLInputElement>(null);
  const [email, setEmail] = useState("");
  const [humanRole, setHumanRole] = useState<Role>("operator");
  const [copyState, setCopyState] = useState<"idle" | "copied" | "manual">("idle");
  const create = useMutation({
    mutationFn: async () => {
      const health = client.getQueryData<HealthStatus>(queryKeys.health);
      if (health?.puqiWorkspace !== true || health.status !== "ok") throw new Error("邀请设置已变更，请刷新页面。");
      const recipient = email.trim();
      const invite = await accessApi.createCompanyInvite(companyId, {
        allowedJoinTypes: "human", email: recipient, humanRole,
      });
      return { id: invite.id, recipient, url: new URL(invite.inviteUrl, window.location.origin).href };
    },
    onSuccess: onCreated,
    gcTime: 0,
  });
  const { data: latest, reset } = create;
  // Discard the URL for good, even if the next revocation is for another link.
  useEffect(() => {
    if (latest && latest.id === revokedId) reset();
  }, [latest, revokedId, reset]);

  function resetResult() {
    setCopyState("idle");
    reset();
  }

  async function copyLink(url: string) {
    try {
      await copyTextToClipboard(url);
      setCopyState("copied");
    } catch {
      linkField.current?.focus();
      linkField.current?.select();
      setCopyState("manual");
    }
  }

  return (
    <section className={`${ANALYTICS_NO_CAPTURE_CLASS} max-w-xl space-y-5`}>
      <div className="space-y-1">
        <h2 className="font-semibold">按邮箱邀请</h2>
        <p className="text-sm text-muted-foreground">链接 72 小时内有效。对方用受邀邮箱登录并确认后即可加入，无需另行审批。</p>
      </div>
      <form className="space-y-4" onSubmit={(event) => {
        event.preventDefault();
        if (!email.trim() || create.isPending || latest) return;
        resetResult();
        create.mutate();
      }}>
        <label className="block space-y-2 text-sm font-medium">
          <span>受邀人邮箱</span>
          <Input name="email" type="email" autoComplete="off" required maxLength={254}
            placeholder="name@company.com" value={email} disabled={create.isPending}
            onChange={(event) => { setEmail(event.target.value); resetResult(); }} />
        </label>
        <fieldset className="space-y-2" disabled={create.isPending}>
          <legend className="text-sm font-medium">公司权限</legend>
          <div className="grid gap-3 sm:grid-cols-2">
            {roles.map(({ value, label, detail }) => (
              <label key={value} className="flex cursor-pointer items-start gap-3 rounded-lg border p-3 has-checked:border-foreground">
                <input type="radio" name="invite-role" value={value} className="mt-1 accent-primary"
                  checked={humanRole === value} onChange={() => { setHumanRole(value); resetResult(); }} />
                <span className="text-sm font-medium">{label}
                  <span className="block text-xs font-normal text-muted-foreground">{detail}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        {create.isError && (
          <p role="alert" className="text-sm text-destructive">
            无法创建邀请，请检查邮箱和公司邀请权限。若连接中断，请先查看邀请记录。
          </p>
        )}
        {!latest && (
          <div className="flex justify-end">
            <Button disabled={!email.trim() || create.isPending} type="submit">
              {create.isPending ? "正在生成…" : "生成专属链接"}
            </Button>
          </div>
        )}
      </form>
      {latest && (
        <div className="space-y-3 rounded-lg bg-muted p-4 text-sm">
          <p role="status" className="wrap-anywhere">系统不会自动发信。请把链接单独发给 <strong>{latest.recipient}</strong>，离开此页后无法再次查看。</p>
          <Input ref={linkField} aria-label="专属邀请链接" readOnly value={latest.url}
            className="bg-background" onFocus={(event) => event.currentTarget.select()} />
          {copyState === "manual" && <p role="status">链接已选中，请手动复制。</p>}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button variant="ghost" asChild><a href={mailLink(latest.recipient, latest.url)}><Mail />打开邮箱写信</a></Button>
            <Button type="button" onClick={() => void copyLink(latest.url)}>
              {copyState === "copied" ? <><Check />已复制</> : <><Copy />复制链接</>}
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
