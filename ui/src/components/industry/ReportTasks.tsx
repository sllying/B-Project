import { useMemo, useState } from "react";
import { industryExpired } from "@/api/industry";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/select";
import type { IndustryTasksProps } from "@/hooks/useIndustry";
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy";
import { formatMonitorAbsoluteFull } from "@/lib/issue-monitor";
import { cn } from "@/lib/utils";
import { reportRate, reportTasks, reportZone, type ReportTask } from "./report-model";

function TaskDeadline({ dueAt, timeZone }: { dueAt: string; timeZone: string }) {
  const zone = reportZone(timeZone);
  return <p>下次截止 <time className="font-mono" dateTime={dueAt}>
    {formatMonitorAbsoluteFull(dueAt, { locale: "zh-CN", timeZone: zone })}
  </time>（{zone === timeZone ? "截止时区" : "显示时区"} {zone}）</p>;
}

function TaskRows({ rows, open }: { rows: ReportTask[]; open: IndustryTasksProps["open"] }) {
  const [limit, setLimit] = useState(5);
  return <>
    <ul className="grid min-w-0 divide-y">
      {rows.slice(0, limit).map(({ batch, notes, section, dueAt }) =>
        <li key={batch.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2 py-2">
          <div className="grid min-w-0 flex-1 gap-1 wrap-anywhere">
            <p className="text-xs text-muted-foreground">
              询价 <bdi className="font-mono">{batch.quoteId.slice(0, 8)}</bdi>
              {" · "}批次 <bdi className="font-mono">{batch.id.slice(0, 8)} · v{batch.version}</bdi>
            </p>
            {notes.length > 0 && <p>{notes.join(" · ")}</p>}
            {dueAt && <TaskDeadline dueAt={dueAt} timeZone={batch.timeZone} />}
          </div>
          <Button type="button" size="sm" variant="outline" aria-label={`打开批次 ${batch.id}`}
            onClick={() => open(batch.quoteId, batch.id, section)}>查看批次</Button>
        </li>)}
    </ul>
    {rows.length > limit && <Button type="button" size="sm" variant="ghost" className="justify-self-start"
      onClick={() => setLimit(limit + 10)}>查看更多（剩 {rows.length - limit} 批）</Button>}
  </>;
}

function Inbox({ board, open }: IndustryTasksProps) {
  const { batches, canManage } = board;
  const { groups, management } = useMemo(() => reportTasks({ batches, canManage }), [batches, canManage]);
  const [selected, setSelected] = useState("");
  const available = Object.entries(groups).filter(([, rows]) => rows.length > 0);
  const current = available.find(([group]) => group === selected) ?? available[0];
  return <section aria-label="跟办待办与管理风险"
    className={cn("grid min-w-0 gap-3 text-sm", ANALYTICS_NO_CAPTURE_CLASS)}>
    <div className="grid min-w-0 gap-1">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">我的跟办待办</h3>
        {current && <NativeSelect className="w-auto min-w-0 max-w-full text-base md:text-sm"
          aria-label="按职责查看待办" value={current[0]} onChange={event => setSelected(event.target.value)}>
          {available.map(([name, rows]) => <option key={name} value={name}>{name} · {rows.length} 批</option>)}
        </NativeSelect>}
      </div>
      {current ? <TaskRows key={current[0]} rows={current[1]} open={open} />
        : <p className="text-muted-foreground">暂无需要你处理的批次。</p>}
    </div>
    {management && <div className="grid min-w-0 gap-1 border-t pt-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="font-medium">管理风险 · 有权查看的批次</h3>
        <span>回执率 <strong className="font-mono">{reportRate(management)}</strong></span>
      </div>
      <p className="text-xs text-muted-foreground">已到期且提交过的期数 / 到期总期数。退回保留首报，提前提交到期后计入。</p>
      <p className="flex flex-wrap gap-x-4 gap-y-1">
        <span className={management.overdue ? "text-destructive" : undefined}>超期未交 {management.overdue} 期</span>
        <span>退回待补 {management.returned} 期</span>
        <span>已交待验 {management.awaitingReview} 期</span>
      </p>
      {management.risks.length ? <TaskRows rows={management.risks} open={open} />
        : <p className="text-muted-foreground">暂无需跟进的风险记录。</p>}
    </div>}
  </section>;
}

export function ReportTasks(props: IndustryTasksProps) {
  const { board, userId } = props;
  if (!userId || industryExpired(board)) return null;
  return <Inbox key={JSON.stringify([board.companyId, userId, board.viewerRevision])} {...props} />;
}
