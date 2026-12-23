import { useRef, useState, type FormEvent } from "react";
import type { IndustryPeriod } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/select";
import type { IndustryProps } from "@/hooks/useIndustry";
import { BatchEvidenceFields } from "./BatchDocumentFields";
import { documentHint } from "./BatchLineFields";
import { newReportDraft, reportAction, reportAssigned, reportCommand, type IssueCode, type ReportDraft } from "./report-model";

export const issueLabels: Record<IssueCode, string> = {
  missing: "资料缺失", quantity: "数量偏差", document: "凭证有误", quality: "质量异常",
};

const issues = Object.entries(issueLabels).map(([code, label]) => <option key={code} value={code}>{label}</option>);

type Props = Pick<IndustryProps, "batch" | "pending" | "run" | "userId"> & { period: IndustryPeriod };

export function ReportForm(props: Props) {
  const { batch, userId, period } = props;
  const action = reportAction(batch, period, userId);
  // Keep each authorized role mounted across period switches. Losing a role
  // destroys all its drafts without affecting the other editor.
  return <>
    {reportAssigned(batch, userId, "follow") &&
      <ReportEditor key="follow" {...props} action={action === "submitReport" ? action : null} />}
    {reportAssigned(batch, userId, "review") &&
      <ReportEditor key="review" {...props} action={action === "reviewReport" ? action : null} />}
  </>;
}

function ReportEditor({ batch, pending, run, userId, period, action }: Props & { action: ReturnType<typeof reportAction> }) {
  // A return starts a new decision. Ordinary refreshes and unrelated batch
  // writes keep the user's draft bound to its original facts until rechecked.
  const key = JSON.stringify([period.dueAt, period.history.at(-1)?.id]);
  const [drafts, setDrafts] = useState<Record<string, ReportDraft>>({});
  const [error, setError] = useState<{ key: string; message: string }>();
  const [confirmed, setConfirmed] = useState(0);
  const sending = useRef(false);
  if (!action) return null;
  if (batch.version < confirmed) return <p role="status">已收到办理回执，请等待批次更新后再操作。</p>;

  const draft = drafts[key] ?? newReportDraft(batch.version);
  const stale = draft.version !== batch.version;
  const reviewing = action === "reviewReport";
  const returning = draft.decision === "return";
  const needsEvidence = period.status === "returned" && !period.changed;
  const label = reviewing ? "主管核验" : "跟单人确认";

  function edit(changes: Partial<ReportDraft>) {
    setError(undefined);
    setDrafts(current => ({ ...current, [key]: { ...draft, ...changes } }));
  }

  function clear(expected?: ReportDraft) {
    setError(undefined);
    setDrafts(current => {
      if (expected && current[key] !== expected) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || sending.current || stale) return;
    const command = reportCommand(batch, period, userId, draft);
    if (typeof command === "string") {
      setError({ key, message: command });
      return;
    }
    setError(undefined);
    sending.current = true;
    try {
      await run(command, result => {
        if (result.action !== command.action || !("receipt" in result)) return;
        const { version } = result.receipt;
        setConfirmed(current => Math.max(current, version));
        clear(draft);
      });
    } finally {
      sending.current = false;
    }
  }

  return <form key={key} autoComplete="off" className="min-w-0" onSubmit={submit}>
    <fieldset disabled={pending} className="grid min-w-0 gap-3 rounded-md bg-muted/50 p-3">
      <legend className="sr-only">{label}</legend>
      <h4 className="font-medium">{label}</h4>
      {reviewing ? <>
        <label className="grid min-w-0 gap-1">
          核验结果
          <NativeSelect className="min-w-0 text-base md:text-sm" required value={draft.decision}
            onChange={event => edit({ decision: event.target.value as ReportDraft["decision"] })}>
            <option value="">选择核验结果</option>
            <option value="accept" disabled={period.changed}>验收本期回执</option>
            <option value="return">退回跟单人补充</option>
          </NativeSelect>
        </label>
        {returning && <label className="grid min-w-0 gap-1">
          退回理由
          <NativeSelect className="min-w-0 text-base md:text-sm" required value={draft.reason}
            onChange={event => edit({ reason: event.target.value as ReportDraft["reason"] })}>
            <option value="">请选择理由</option>
            {issues}
          </NativeSelect>
        </label>}
      </> : <>
        <p className="text-muted-foreground">
          {needsEvidence ? "请补充本期未提交过的凭证，或选择本期未报过的勘误类别并附凭证。" : "核对上方汇总即可，无需重填。"}
          勘误保留在本期回执，不会改动原始单据。
        </p>
        <label className="grid min-w-0 gap-1">
          补充或勘误
          <NativeSelect className="min-w-0 text-base md:text-sm" required={needsEvidence} value={draft.supplement}
            onChange={event => edit({ supplement: event.target.value as ReportDraft["supplement"] })}>
            <option value="">{needsEvidence ? "请选择补充或勘误类别" : "汇总无误，无需补录（0 分钟）"}</option>
            <option value="evidence">只补凭证</option>
            {issues}
          </NativeSelect>
        </label>
        {draft.supplement && <>
          <BatchEvidenceFields value={draft.evidence} label="补充凭证" onChange={evidence => edit({ evidence })} />
          <p className="text-xs text-muted-foreground">{documentHint}</p>
          <label className="grid min-w-0 gap-1">
            实际补录用时（分钟）
            <Input required type="number" min={0} max={10080} step={1} value={draft.minutes}
              onChange={event => edit({ minutes: event.target.value })} />
          </label>
        </>}
      </>}
      {stale ? <p role="alert">批次从版本 {draft.version} 更新到 {batch.version}，请重新核对汇总和反馈。</p>
        : error?.key === key && <p role="alert" className="text-destructive">{error.message}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button type="button" size="sm" variant="ghost" disabled={!drafts[key]} onClick={() => clear()}>重置</Button>
        {stale ? <Button key="recheck" type="button" size="sm" variant="outline"
          onClick={() => edit({ version: batch.version, decision: "" })}>已核对新版本</Button>
          : <Button key="submit" type="submit" size="sm"
              disabled={reviewing ? !draft.decision || (period.changed && !returning) : needsEvidence && !draft.supplement}>
              {reviewing ? (returning ? "确认退回" : draft.decision ? "确认验收" : "确认核验结果") : "确认并提交本期"}
            </Button>}
      </div>
    </fieldset>
  </form>;
}
