import { useLayoutEffect, useMemo, useState, type FormEvent } from "react";
import { industryRoleSchema, type IndustryBatchAssignment, type IndustryDetail, type IndustryRole } from "@paperclipai/shared";
import { industryAssignmentActive } from "@/api/industry";
import { toDateTimeLocalValue } from "@/components/issue-properties/helpers";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/select";
import { validUntil } from "@/components/coordination/people-scope";
import type { IndustryProps } from "@/hooks/useIndustry";
import { formatDateTime } from "@/lib/utils";

export const industryRoleLabels: Record<IndustryRole, string> = {
  follow: "跟单", receive: "收货", inspect: "质检", review: "管理验收",
};

type Candidates = IndustryDetail["candidates"];

function useNames(candidates: Candidates) {
  return useMemo(() => {
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const { name } of candidates) {
      if (seen.has(name)) duplicates.add(name);
      seen.add(name);
    }
    return new Map(candidates.map(({ userId, name }) =>
      [userId, duplicates.has(name) || !name ? `${name || "成员"} · ${userId}` : name] as const));
  }, [candidates]);
}

export function IndustryAssignmentFields({ role, candidates, userId, expiresAt, onChange, disabled }: {
  role: IndustryRole;
  candidates: Candidates;
  userId: string;
  expiresAt: string;
  onChange: (userId: string, expiresAt: string) => void;
  disabled: boolean;
}) {
  const names = useNames(candidates);
  return (
    <div className="@container min-w-0">
      <div className="grid min-w-0 gap-2 @lg:grid-cols-2">
        <label className="grid min-w-0 gap-1">{industryRoleLabels[role]}人
          <NativeSelect className="min-w-0 text-base md:text-sm" required disabled={disabled}
            value={names.has(userId) ? userId : ""} onChange={event => onChange(event.target.value, expiresAt)}>
            <option value="">{names.size ? "选择有权成员" : "暂无有权成员"}</option>
            {Array.from(names, ([id, name]) => <option key={id} value={id}>{name}</option>)}
          </NativeSelect>
        </label>
        <label className="grid min-w-0 gap-1">{industryRoleLabels[role]}到期时间（本地）
          <Input required type="datetime-local" value={expiresAt} disabled={disabled}
            onChange={event => onChange(userId, event.target.value)} />
        </label>
      </div>
    </div>
  );
}

type Draft = {
  role: IndustryRole; userId: string; expiresAt: string; version: number; revoke: boolean; activeHolder: boolean;
};

export function IndustryAssignments({ detail, batch, userId, run, pending }: IndustryProps) {
  const names = useNames(detail.candidates);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState("");
  function active(item: IndustryBatchAssignment) {
    return industryAssignmentActive(item) && names.has(item.userId) &&
      (item.userId !== userId || batch.roles.includes(item.role));
  }
  const holder = batch.assignments.find(item => item.role === draft?.role);
  const activeHolder = !!holder && active(holder);
  // Rejoining under the same user ID does not renew the old assignment.
  // Require an explicit selection even if the form was already open.
  useLayoutEffect(() => {
    if (!draft || draft.revoke || !draft.userId) return;
    if (!names.has(draft.userId) || (draft.activeHolder && !activeHolder && holder?.userId === draft.userId)) {
      setDraft({ ...draft, userId: "", activeHolder: false });
    }
  }, [draft, names, activeHolder, holder]);
  if (!detail.canManage) return null;
  const changed = draft && draft.version !== batch.version;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!draft || pending || changed) return;
    // The local input displays minutes. Keep the original seconds and offset
    // when changing the holder without editing the deadline.
    const expiresAt = validUntil(holder && draft.expiresAt === toDateTimeLocalValue(holder.expiresAt)
      ? holder.expiresAt : draft.expiresAt);
    if (!draft.revoke && (!names.has(draft.userId) || !expiresAt || toDateTimeLocalValue(expiresAt) !== draft.expiresAt)) {
      return setError("请选择有权成员和有效的将来到期时间。");
    }
    setError("");
    void run({
      action: "assign", quoteId: detail.quoteId, batchId: batch.id, expectedVersion: draft.version,
      role: draft.role, userId: draft.revoke ? null : draft.userId, expiresAt: draft.revoke ? null : expiresAt,
    }, () => setDraft(null));
  }

  return (
    <section className="grid min-w-0 gap-2">
      <h3 className="font-medium">本批分工</h3>
      <ul className="divide-y divide-border">
        {industryRoleSchema.options.map(role => {
          const current = batch.assignments.find(item => item.role === role);
          const valid = !!current && active(current);
          function edit(revoke: boolean) {
            setError("");
            setDraft({
              role, revoke, version: batch.version, userId: valid ? current.userId : "", activeHolder: valid,
              expiresAt: toDateTimeLocalValue(current?.expiresAt),
            });
          }
          return (
            <li key={role} className="grid min-w-0 gap-2 py-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 break-all">
                  <span className="font-medium">{industryRoleLabels[role]}</span>
                  {current ? <> · {valid ? names.get(current.userId) : <>
                    <span className="text-destructive">{current.inactive || !names.has(current.userId)
                      ? "分工已失效" : "授权待核对"}，不可办理</span>
                    {" · "}原成员 <bdi className="font-mono">{current.userId.slice(0, 8)}</bdi>
                  </>}
                    <span className="ml-2 font-mono text-xs text-muted-foreground">
                      {valid ? "至" : "原截止"} {formatDateTime(current.expiresAt)}
                    </span>
                  </> : " · 待指定"}
                </div>
                {!draft && <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="outline" disabled={pending || !names.size} onClick={() => edit(false)}>
                    {current ? valid ? "改派或改期" : "重新指定" : "指定成员"}
                  </Button>
                  {current && <Button size="sm" variant="ghost" disabled={pending} onClick={() => edit(true)}>撤权</Button>}
                </div>}
              </div>
              {draft?.role === role && <form className="grid min-w-0 gap-3" autoComplete="off" onSubmit={submit}>
                {draft.revoke
                  ? <p>撤销本批{industryRoleLabels[role]}权限后，此职责将待指定。已登记的凭据会保留。</p>
                  : <IndustryAssignmentFields role={role} candidates={detail.candidates} disabled={pending}
                      userId={draft.userId} expiresAt={draft.expiresAt}
                      onChange={(userId, expiresAt) => { setError(""); setDraft({ ...draft, userId, expiresAt, activeHolder }); }} />}
                {changed && <p role="alert">分工或批次已有变化，请先核对上方最新记录。
                  <Button type="button" variant="link" disabled={pending}
                    onClick={() => setDraft({ ...draft, version: batch.version })}>已核对版本 {batch.version}</Button>
                </p>}
                {error && <p role="alert" className="text-destructive">{error}</p>}
                <div className="flex items-center justify-between gap-2">
                  <Button type="button" variant="ghost" disabled={pending} onClick={() => setDraft(null)}>取消</Button>
                  <Button type="submit" variant={draft.revoke ? "destructive" : "default"}
                    disabled={pending || !!changed || (draft.revoke ? !current : !names.has(draft.userId))}>
                    {draft.revoke ? "确认撤权" : "确认分工与期限"}
                  </Button>
                </div>
              </form>}
            </li>
          );
        })}
      </ul>
      {!names.size && <p className="text-muted-foreground">请先核对成员的单据和任务权限，再刷新可选人员。</p>}
    </section>
  );
}
