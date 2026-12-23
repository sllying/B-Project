import { useMemo, useRef, useState } from "react";
import { industryRoleSchema, type IndustryAssignment } from "@paperclipai/shared";
import { validUntil } from "@/components/coordination/people-scope";
import { toDateTimeLocalValue } from "@/components/issue-properties/helpers";
import { Button } from "@/components/ui/button";
import type { IndustryBatchProps } from "@/hooks/useIndustry";
import { IndustryAssignmentFields, industryRoleLabels } from "./IndustryAssignments";
import { ReportScheduleFields, defaultReportSchedule } from "./ReportScheduleFields";
import { BatchPicker } from "./BatchPicker";
import { BatchRecovery } from "./BatchRecovery";
import { useBatchReview } from "./BatchReview";
import { inspectSelection, sourceIndex, type Selection } from "./batch-lines";

export function BatchPanel(props: IndustryBatchProps) {
  const { batch, detail } = props;
  if (!detail.canManage && !batch?.roles.some(role => role !== "review")) return null;
  return <div className="@container min-w-0">
    {batch ? <BatchRecovery {...props} batch={batch} /> : <NewBatch {...props} />}
  </div>;
}

function NewBatch(props: IndustryBatchProps) {
  const { detail, pending } = props;
  const [roster, setRoster] = useState<IndustryAssignment[]>(() =>
    industryRoleSchema.options.map(role => ({ role, userId: "", expiresAt: "" })));
  const [schedule, setSchedule] = useState(defaultReportSchedule);
  const [drafts, setDrafts] = useState<Selection>(() => new Map());
  const [paste, setPaste] = useState("");
  const picker = useRef<HTMLDivElement>(null);
  const index = useMemo(() => sourceIndex(detail.lines, detail.batches), [detail.lines, detail.batches]);
  const report = useMemo(() => inspectSelection(drafts, index), [drafts, index]);
  const { error, review, check, clearError } = useBatchReview(props, index);
  const missing = [...drafts.keys()].filter(id => !index.byId.has(id));

  function preflight() {
    if (paste.trim()) return check("粘贴区仍有未填入的行。请先匹配追加，或清空粘贴区。");
    if (!drafts.size) return check("请先选择已签明细。");
    if (report.errors.size || report.lines.length !== drafts.size) return check("请补齐所有已选明细，可筛选待补或有疑点的行。");
    const assignments: IndustryAssignment[] = [];
    for (const { role, userId, expiresAt } of roster) {
      const end = validUntil(expiresAt);
      if (!userId || !end || toDateTimeLocalValue(end) !== expiresAt) {
        return check(`请选择${industryRoleLabels[role]}人，并填写有效的将来到期时间。`);
      }
      assignments.push({ role, userId, expiresAt: end });
    }
    return check({
      action: "preflight", quoteId: detail.quoteId, quoteVersion: detail.quoteVersion,
      assignments, schedule, lines: report.lines,
    });
  }

  if (!detail.lines.length) return <p>暂无可登记的已签明细，请核对询价验收和访问权限。</p>;
  if (review) return review;
  return <fieldset disabled={pending} className="grid min-w-0 gap-4" onChange={clearError}>
    <div ref={picker} tabIndex={-1} className="min-w-0">
      <BatchPicker lines={detail.lines} index={index} drafts={drafts} report={report} paste={paste} setPaste={setPaste}
        change={next => { clearError(); setDrafts(next); }} />
    </div>
    {!!missing.length && <div role="alert">
      {missing.length} 行已不可选，请清除这些行再预检。
      <Button type="button" variant="link" onClick={() => {
        const next = new Map(drafts);
        for (const id of missing) next.delete(id);
        setDrafts(next);
      }}>清除不可选行</Button>
    </div>}
    <section className="grid min-w-0 gap-2">
      <h3 className="font-medium">本批分工与权限期限</h3>
      <p className="text-muted-foreground">跟单人负责核实未知项与提交回执，收货人登记到货，质检人核对检验，管理验收人核验回执。</p>
      {roster.map(item => <IndustryAssignmentFields key={item.role} {...item} disabled={pending} candidates={detail.candidates}
        onChange={(userId, expiresAt) => setRoster(roster.map(row => row.role === item.role
          ? { ...row, userId, expiresAt } : row))} />)}
      {roster[0].expiresAt && roster.some(row => !row.expiresAt) &&
        <Button type="button" size="sm" variant="outline" className="justify-self-start"
        onClick={() => setRoster(roster.map(row => ({ ...row, expiresAt: row.expiresAt || roster[0].expiresAt })))}>
        用跟单期限补齐空白时间
      </Button>}
      {roster[0].userId && roster[0].userId === roster.find(row => row.role === "review")?.userId &&
        <p role="status">跟单人不能核验自己提交的回执，请另选管理验收人或在核验前改派。</p>}
    </section>
    <ReportScheduleFields value={schedule} onChange={setSchedule} disabled={pending} />
    {error && <p role="alert" className="text-destructive">{error}</p>}
    <p className="text-muted-foreground">预检不写入，确认后才登记。</p>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Button type="button" variant="ghost" onClick={() => {
        picker.current?.focus({ preventScroll: true });
        picker.current?.scrollIntoView?.({ block: "start" });
      }}>返回选行</Button>
      <Button type="button" onClick={preflight}>预检所选 {drafts.size} 行</Button>
    </div>
  </fieldset>;
}
