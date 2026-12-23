import { useMemo, useState } from "react";
import type {
  IndustryBatch, IndustryPeriod, IndustryReport, IndustryReportEvent, IndustryReportSnapshot,
} from "@paperclipai/shared";
import { industryExpired } from "@/api/industry";
import { Evidence } from "@/components/quotes/QuoteLineFields";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/select";
import type { IndustryProps } from "@/hooks/useIndustry";
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy";
import { formatMonitorAbsoluteFull } from "@/lib/issue-monitor";
import { cn, formatNumber } from "@/lib/utils";
import { PurchaseDocument } from "./BatchLineFields";
import { issueLabels, ReportForm } from "./ReportForm";
import { ReportScheduleSummary } from "./ReportScheduleFields";
import { reportAction, reportAssigned, reportGuidance, reportRate, reportZone } from "./report-model";

const statusLabel = {
  pending: "本期待交", overdue: "超期未交", returned: "退回待补", submitted: "已交待验", accepted: "已验收",
};
const eventLabel = { submitted: "提交", returned: "退回", accepted: "验收" };

function Snapshot({ data, quality }: { data: IndustryReportSnapshot; quality: boolean }) {
  return <div className="grid min-w-0 gap-1 tabular-nums">
    <p>采购登记 {data.registered} 行 · 失败 {data.failed} 行 · 外部结果待核对 {data.unknown} 行</p>
    {data.totals.length ? <ul className="grid min-w-0 gap-2">
      {data.totals.map(t => <li className="grid min-w-0 gap-1" key={t.unit}>
        <div className="flex flex-wrap gap-x-4 gap-y-1 font-medium">
          <span>{t.unit}</span>
          {!quality && <span>未到 {formatNumber(t.outstanding)}</span>}
          <span>待检 {formatNumber(t.pending)}</span>
          <span className={t.rejected ? "text-destructive" : undefined}>不合格 {formatNumber(t.rejected)}</span>
          {quality && <span>未到 {formatNumber(t.outstanding)}</span>}
        </div>
        <p className="text-xs text-muted-foreground">
          已登记 {formatNumber(t.ordered)} · 实收 {formatNumber(t.received)} · 合格 {formatNumber(t.qualified)}
        </p>
      </li>)}
    </ul> : <p className="text-muted-foreground">暂无已登记采购数量。请先核对失败项或外部结果。</p>}
  </div>;
}

function SourceList({ lines }: Pick<IndustryBatch, "lines">) {
  const [expanded, setExpanded] = useState(false);
  const [limit, setLimit] = useState(5);
  if (!lines.length) return null;
  return <details onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary className="cursor-pointer py-1 font-medium">当前询价与采购凭证 · {lines.length} 行</summary>
    {expanded && <>
      <ol className="divide-y text-xs">
        {lines.slice(0, limit).map(line => <li key={line.lineId} className="grid gap-1 py-2">
          <p>询价第 {line.lineNo} 行 · 行版本 {line.lineVersion} · 批次版本 {line.batchVersion} · {
            line.status === "registered" ? "已登记" : line.status === "unknown" ? "外部结果待核对" : "登记失败"
          }</p>
          <p>原件 <Evidence value={line.source} /></p>
          <PurchaseDocument value={line.document} />
          {line.evidence && <p>核实依据 <Evidence value={line.evidence} /></p>}
          {line.reconciliation && <p>
            未到 {formatNumber(line.reconciliation.outstanding)} · 待检 {formatNumber(line.reconciliation.pending)}
            {" · "}不合格 {formatNumber(line.reconciliation.rejected)} {line.unit}
          </p>}
        </li>)}
      </ol>
      {lines.length > limit && <Button variant="ghost" size="sm" type="button" onClick={() => setLimit(limit + 10)}>
        查看更多凭证（剩 {lines.length - limit} 行）
      </Button>}
      <p className="text-xs text-muted-foreground">逐笔到货和检验凭证见“收货与质检”。</p>
    </>}
  </details>;
}

function EventInfo({ entry, zone, userId }: { entry: IndustryReportEvent; zone: string; userId: string }) {
  return <div className="grid gap-1">
    <p>
      <strong>{eventLabel[entry.status]}</strong> · 批次版本 {entry.batchVersion}
      {entry.minutes !== null && <> · 补录 {entry.minutes} 分钟</>}
      {entry.correction && <> · 勘误 {issueLabels[entry.correction]}</>}
      {entry.reason && <> · 退回理由 <strong>{issueLabels[entry.reason]}</strong></>}
    </p>
    {entry.evidence && <p>补充凭证 <Evidence value={entry.evidence} /></p>}
    <p className="text-xs text-muted-foreground">
      <time className="font-mono" dateTime={entry.createdAt}>
        {formatMonitorAbsoluteFull(entry.createdAt, { locale: "zh-CN", timeZone: zone })}
      </time> · {entry.actorUserId === userId ? "本人" : <bdi className="font-mono">{entry.actorUserId}</bdi>}
    </p>
  </div>;
}

function History({ period, batch, userId }: { period: IndustryPeriod; batch: IndustryBatch; userId: string }) {
  const [expanded, setExpanded] = useState(false);
  const { history, changed } = period;
  const submitted = history.findLast(item => item.status === "submitted");
  const feedback = history.findLast(item => item.status !== "submitted");
  const quality = batch.schedule.template === "quality";
  const zone = reportZone(batch.timeZone);
  if (!submitted) return null;
  return <div className="grid min-w-0 gap-2">
    <h4 className="font-medium">本期最近提交与主管反馈</h4>
    {feedback && feedback.batchVersion < submitted.batchVersion && <>
      <EventInfo entry={feedback} zone={zone} userId={userId} />
      <p className="text-xs text-muted-foreground">已针对上次退回重新提交</p>
    </>}
    <EventInfo entry={submitted} zone={zone} userId={userId} />
    {feedback && feedback.batchVersion > submitted.batchVersion &&
      <EventInfo entry={feedback} zone={zone} userId={userId} />}
    {changed && <div className="grid gap-1 border-l pl-3">
      <p className="font-medium">提交时的汇总</p>
      <Snapshot data={submitted.snapshot} quality={quality} />
      <p role="status" className="text-muted-foreground">
        {period.status === "submitted" ? "提交后跟办汇总已变化，主管须退回核对后再验收。"
          : period.status === "accepted" ? "后续跟办汇总有变化，已验收的回执保持原记录。"
            : "退回的回执与当前汇总不同，请核对后再提交。"}
      </p>
    </div>}
    <details onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary className="cursor-pointer py-1">本期全部记录与当时汇总（{history.length}）</summary>
      {expanded && <ol className="divide-y">
        {history.map(entry => <li key={entry.id} className="grid min-w-0 gap-2 py-2">
          <EventInfo entry={entry} zone={zone} userId={userId} />
          <Snapshot data={entry.snapshot} quality={quality} />
          <p className="text-xs text-muted-foreground">记录 <bdi className="font-mono">{entry.id}</bdi></p>
        </li>)}
      </ol>}
    </details>
  </div>;
}

function ReportView({ report, batch, userId, pending, run, detail }: IndustryProps & { report: IndustryReport }) {
  const { periods } = report;
  const zone = useMemo(() => reportZone(batch.timeZone), [batch.timeZone]);
  const format = useMemo(() => new Intl.DateTimeFormat("zh-CN", {
    timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }), [zone]);
  const [selected, setSelected] = useState(() => periods.find(p => reportAction(batch, p, userId))?.dueAt
    ?? periods.find(p => p.status !== "accepted")?.dueAt ?? periods.at(-1)?.dueAt);
  const period = periods.find(item => item.dueAt === selected) ?? periods.at(-1);
  const candidates = useMemo(() => detail.canManage ? new Set(detail.candidates.map(item => item.userId)) : undefined,
    [detail.canManage, detail.candidates]);
  const guidance = period && reportGuidance(batch, period, userId, detail.canManage, candidates);
  return <section aria-label="每周管理回执" className={cn(
    "@container grid min-w-0 gap-3 text-sm wrap-anywhere", ANALYTICS_NO_CAPTURE_CLASS,
  )}>
    <ReportScheduleSummary schedule={batch.schedule} />
    <div className="grid min-w-0 gap-1">
      <p>到期回执率 <strong className="font-mono">{reportRate(report)}</strong></p>
      <p className="text-xs text-muted-foreground">按已到期中提交过的期数计算。退回和补交同一期只计一次。</p>
      <p className="flex flex-wrap gap-x-4 gap-y-1 tabular-nums">
        <span className={report.overdue ? "text-destructive" : undefined}>超期未交 {report.overdue} 期</span>
        <span>退回待补 {report.returned} 期</span>
        <span>已交待验 {report.awaitingReview} 期</span>
        <span>已验收 {report.accepted} 期</span>
      </p>
    </div>
    {period ? <>
      <label className="grid min-w-0 gap-1">
        选择回执截止期（{zone}）
        <NativeSelect className="min-w-0 text-base md:text-sm" value={period.dueAt}
          onChange={event => setSelected(event.target.value)}>
          {periods.map(item => <option key={item.dueAt} value={item.dueAt}>
            {format.format(Date.parse(item.dueAt))} · {statusLabel[item.status]}{item.escalated ? " · 需升级" : ""}
          </option>)}
        </NativeSelect>
      </label>
      <div className="flex flex-wrap items-center gap-2" role="status">
        <Badge variant={period.status === "overdue" ? "destructive" : "secondary"}>{statusLabel[period.status]}</Badge>
        <time dateTime={period.dueAt} className="font-mono">
          {formatMonitorAbsoluteFull(period.dueAt, { timeZone: zone, locale: "zh-CN" })}
        </time>
        {period.escalated && <span className="text-destructive">
          {period.status === "submitted" ? "核验已到升级时间" : "跟单已到升级时间"}
        </span>}
      </div>
      <div className="grid min-w-0 gap-2">
        <h4 className="font-medium">当前跟办汇总 · 批次版本 {batch.version}</h4>
        <Snapshot data={batch} quality={batch.schedule.template === "quality"} />
        {reportAssigned(batch, userId, "follow") && <SourceList lines={batch.lines} />}
      </div>
      <History key={period.dueAt} period={period} batch={batch} userId={userId} />
      {guidance && <p className="text-muted-foreground">{guidance}</p>}
      <ReportForm period={period} batch={batch} userId={userId} pending={pending} run={run} />
    </> : <p className="text-muted-foreground">暂无开放的回执周期，请核对批次截止设置。</p>}
  </section>;
}

export function ReportPanel(props: IndustryProps) {
  const { companyId, userId, board, detail, batch } = props;
  if (!userId || !batch.report || companyId !== board.companyId || companyId !== detail.companyId ||
      board.viewerRevision !== detail.viewerRevision || industryExpired(board) || industryExpired(detail) ||
      batch.quoteId !== detail.quoteId || batch.issueId !== detail.issueId ||
      (!detail.canManage && !reportAssigned(batch, userId, "follow") && !reportAssigned(batch, userId, "review"))) return null;
  return <ReportView key={JSON.stringify([companyId, userId, detail.viewerRevision, detail.quoteId, batch.id])}
    {...props} report={batch.report} />;
}
