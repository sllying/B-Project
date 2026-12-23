import { useEffect, useMemo, useRef, useState } from "react";
import type { IndustryBoard, IndustryCommand, IndustryDetail, QuoteSummary } from "@paperclipai/shared";
import { ChevronDown, ChevronUp, ClipboardList, RefreshCw, X } from "lucide-react";
import { ApiError } from "@/api/client";
import type { BoardScope } from "@/api/coordination";
import { industryAssigned, industryWorkspaceKey, type IndustryTarget } from "@/api/industry";
import { PageTabBar } from "@/components/PageTabBar";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/select";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import {
  industryError, useIndustry, useIndustryRequest, type IndustryProps, type IndustryTasksProps,
} from "@/hooks/useIndustry";
import { formatDateTime } from "@/lib/utils";
import { BatchPanel } from "./BatchPanel";
import { IndustryAssignments, industryRoleLabels } from "./IndustryAssignments";
import { ReconciliationPanel } from "./ReconciliationPanel";
import { ReportPanel } from "./ReportPanel";
import { ReportTasks } from "./ReportTasks";

type QuoteRef = Pick<QuoteSummary, "id" | "issueId" | "version" | "updatedAt">;
type Section = Parameters<IndustryTasksProps["open"]>[2];
type Selection = { target: IndustryTarget; batchId: string | null; section?: Section };
type Session = ReturnType<typeof useIndustry>;

const operation: Record<IndustryCommand["action"], string> = {
  preflight: "预检", preflightRetry: "补跑预检", confirm: "开批登记", retry: "补跑登记",
  reconcile: "核实凭据", assign: "变更分工", receive: "登记到货", inspect: "登记检验",
  submitReport: "提交管理回执", reviewReport: "核验回执",
};

// Only finalized, currently readable quote references cross the P1 boundary.
// In particular, opening a task here never calls the pricing-capable P1 detail.
export function IndustryEntry({ quotes, suspended, ...scope }: BoardScope & { quotes: QuoteRef[]; suspended?: boolean }) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const [selection, select] = useState<Selection | null>(null);
  const byId = useMemo(() => new Map(quotes.map(q => [q.id, q])), [quotes]);
  const target = selection?.target;
  const current = target && byId.get(target.quoteId)?.issueId === target.issueId ? target : null;
  const session = useIndustry(scope, current, suspended);
  const { data, error, fetching, checking, refresh } = session;
  const board = useMemo(() => {
    if (!data) return null;
    const batches = data.board.batches.filter(b => byId.get(b.quoteId)?.issueId === b.issueId &&
      (data.board.canManage || b.roles.length > 0));
    return { ...data.board, batches };
  }, [byId, data]);
  const open = !!board && expanded === board.viewerRevision;
  const participant = !!board && (board.canManage || board.batches.length > 0);
  const detail = open && current ? data?.detail : null;
  const batch = detail?.batches.find(item => item.id === selection?.batchId) ?? null;

  useEffect(() => {
    if (selection && (!current || (board && (!open || !detail)))) select(null);
    if (board && (!open || !participant)) setExpanded(null);
  }, [selection, current, board, detail, open, participant]);

  function close() {
    select(null);
    setExpanded(null);
  }
  function choose(quoteId: string, batchId: string | null, section?: Section) {
    const quote = byId.get(quoteId);
    if (!quote || !board || checking || error) return;
    if (batchId ? !board.batches.some(b => b.id === batchId && b.quoteId === quoteId) : !board.canManage) return;
    select({ target: { quoteId, issueId: quote.issueId, viewerRevision: board.viewerRevision }, batchId, section });
  }

  if (!quotes.length || (board && !participant)) return null;
  if (!board && !selection && error instanceof ApiError && [401, 403, 404].includes(error.status)) return null;
  if (!board && !error) return selection && !suspended ? <p role="status" className="text-sm">正在核对本批权限与凭据…</p> : null;

  return (
    <section aria-label="采购跟办" hidden={suspended} inert={suspended} className="grid min-w-0 gap-3 text-sm">
      {error && <div role="alert" className="flex flex-wrap items-center gap-2 text-destructive">
        {industryError(error)}
        <Button size="sm" variant="outline" disabled={fetching} onClick={refresh}>重新核对</Button>
        {selection && <Button size="sm" variant="ghost" onClick={close}>退出跟办</Button>}
      </div>}
      {checking && <p role="status">正在核对跟办权限…</p>}
      {session.resetMessage && <p role="status">{session.resetMessage}
        <Button size="icon-sm" variant="ghost" aria-label="关闭权限提示" onClick={session.dismissReset}><X aria-hidden /></Button>
      </p>}
      {board && <div hidden={checking || !!error} inert={checking || !!error}>
        {!detail ? <>
          <div className="flex flex-wrap items-center gap-2">
            <Button className="h-11" variant="outline" aria-expanded={open}
              onClick={() => { select(null); setExpanded(open ? null : board.viewerRevision); }}>
              <ClipboardList aria-hidden />采购跟办 · {board.batches.length} 批
              {open ? <ChevronUp aria-hidden /> : <ChevronDown aria-hidden />}
            </Button>
            <span className="text-muted-foreground">本人任务与管理回执</span>
            {open && <Button size="icon" variant="ghost" aria-label="刷新跟办任务"
              onClick={refresh} disabled={fetching}><RefreshCw aria-hidden /></Button>}
          </div>
          {open && <div className="grid min-w-0 gap-3 pt-3">
            <div className="flex flex-wrap items-end gap-3">
              {board.batches.length > 0 && <label className="grid min-w-0 flex-1 gap-1">
                查看获权批次
                <NativeSelect className="min-w-0 text-base md:text-sm" value="" onChange={event => {
                  const item = board.batches.find(b => b.id === event.target.value);
                  if (item) choose(item.quoteId, item.id);
                }}>
                  <option value="">选择批次或下方任务</option>
                  {board.batches.map(b => <option key={b.id} value={b.id}>
                    {formatDateTime(b.createdAt)} · 批次 {b.id.slice(0, 8)} · 版本 {b.version}
                  </option>)}
                </NativeSelect>
              </label>}
              {board.canManage && (quotes.length === 1
                ? <Button onClick={() => choose(quotes[0].id, null)}>新建跟办批次</Button>
                : <label className="grid min-w-0 flex-1 gap-1">从已验收询价开批
                  <NativeSelect value="" className="min-w-0 text-base md:text-sm" onChange={event => choose(event.target.value, null)}>
                    <option value="">选择询价单</option>
                    {quotes.map(q => <option key={q.id} value={q.id}>
                      {formatDateTime(q.updatedAt)} · 询价 {q.id.slice(0, 8)} · 版本 {q.version}
                    </option>)}
                  </NativeSelect>
                </label>)}
            </div>
            {board.batches.length
              ? <ReportTasks board={board} userId={scope.userId} open={choose} />
              : <p className="text-muted-foreground">暂无跟办批次。请先备好已有的外部单号与行位，开批时选择询价行并分工。</p>}
          </div>}
        </> : selection && (
          (selection.batchId ? batch && (detail.canManage ||
            batch.roles.some(role => industryAssigned(batch, scope.userId, role))) : detail.canManage)
            ? <IndustryWorkspace key={industryWorkspaceKey({ ...scope, viewerRevision: detail.viewerRevision },
                detail.quoteId, selection.batchId)}
                session={session} board={board} detail={detail} batch={batch} section={selection.section}
                userId={scope.userId} back={() => select(null)} />
            : <p role="status">当前批次已不可见。
              <Button variant="link" onClick={() => select(null)}>返回本人任务</Button></p>
        )}
      </div>}
    </section>
  );
}

function IndustryWorkspace({ session, board, detail, batch, section, userId, back }: {
  session: Session; board: IndustryBoard; detail: IndustryDetail; batch: IndustryProps["batch"] | null;
  section: Section; userId: string; back: () => void;
}) {
  const request = useIndustryRequest(session, detail, batch?.id ?? null);
  const { waiting, notice } = request;
  const feedback = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (waiting || notice) feedback.current?.scrollIntoView?.({ block: "nearest" });
  }, [notice, waiting]);
  const blocked = request.pending || session.checking || !!session.error;
  const common = {
    companyId: board.companyId, userId, board, detail, pending: blocked || !!waiting,
    refresh: session.refresh, run: request.run,
  };
  return (
    <div className="grid min-w-0 gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button size="sm" variant="outline" disabled={blocked || !!waiting} onClick={back}>返回本人任务</Button>
        <h2 className="flex-1 font-semibold">{batch ? "采购跟办" : "新建跟办批次"}</h2>
        <Button size="icon" variant="ghost" aria-label="刷新分工和凭据"
          disabled={blocked || session.fetching} onClick={session.refresh}><RefreshCw aria-hidden /></Button>
      </div>
      <div className="grid min-w-0 gap-1 break-all font-mono text-xs text-muted-foreground">
        <p>询价 {detail.quoteId} · 版本 {detail.quoteVersion}</p>
        {batch && <p>批次 {batch.id} · 版本 {batch.version} · 开批时询价版本 {batch.quoteVersion}</p>}
      </div>
      <p className="text-muted-foreground">仅登记和核对已有凭据。这里不会下单、付款、发信或变更询价签收。</p>
      {(waiting || notice) && <div ref={feedback} className="flex flex-wrap items-center gap-2 rounded-md bg-muted p-3">
        {waiting && <>
          <p role="alert">{operation[waiting.command.action]}结果未确认。
            {waiting.checked ? "记录已刷新，请核对后选择是否重试。" : "请先刷新核对，系统不会自动重发。"}
          </p>
          <Button size="sm" variant="outline" disabled={blocked || session.fetching} onClick={request.check}>刷新记录</Button>
          {waiting.checked && <Button size="sm" variant="ghost" disabled={blocked} onClick={request.abandon}>停止重试</Button>}
          <Button size="sm" disabled={blocked || session.fetching || !waiting.checked} onClick={request.retry}>用原请求重试</Button>
        </>}
        {notice && <>
          <p role={notice.error ? "alert" : "status"} className="min-w-0 flex-1 break-all">{notice.message}</p>
          <Button size="icon-sm" variant="ghost" aria-label="关闭提示" onClick={request.dismiss}><X aria-hidden /></Button>
        </>}
      </div>}
      {batch ? <BatchTabs {...common} batch={batch} initial={section} /> : <BatchPanel {...common} batch={null} />}
    </div>
  );
}

function BatchTabs({ initial, ...props }: IndustryProps & { initial: Section }) {
  const { batch, detail, pending } = props;
  const roles = batch.roles.filter(role => industryAssigned(batch, props.userId, role));
  const lines = detail.canManage || roles.some(role => role !== "review");
  const reports = detail.canManage || roles.includes("follow") || roles.includes("review");
  const tabs = [
    ...(lines ? [{ value: "batch", label: "采购跟单" }, { value: "reconcile", label: "收货与质检" }] : []),
    ...(reports && batch.report ? [{ value: "report", label: "管理回执" }] : []),
    ...(detail.canManage ? [{ value: "assign", label: "分工与权限" }] : []),
  ];
  const [selected, setSelected] = useState<string>(initial ?? (!detail.canManage && !roles.includes("follow") &&
    (roles.includes("receive") || roles.includes("inspect")) ? "reconcile" : "batch"));
  const tab = tabs.find(item => item.value === selected)?.value ?? tabs[0]?.value;
  if (!tab) return <p>暂无可见记录，请刷新后核对分工与授权期限。</p>;
  return (
    <Tabs className="min-w-0 gap-3" value={tab} onValueChange={value => { if (!pending) setSelected(value); }}>
      <p>本人职责　{roles.map(role => industryRoleLabels[role]).join("、") || "仅管理分工与批次"}</p>
      <PageTabBar items={tabs} ariaLabel="跟办事项" align="start" value={tab}
        onValueChange={value => { if (!pending) setSelected(value); }} />
      {tabs.map(({ value }) => (
        <TabsContent key={value} value={value} forceMount className="min-w-0 data-[state=inactive]:hidden">
          {value === "batch" ? <BatchPanel {...props} /> : value === "reconcile" ? <ReconciliationPanel {...props} />
            : value === "report" ? <ReportPanel {...props} /> : <IndustryAssignments {...props} />}
        </TabsContent>
      ))}
    </Tabs>
  );
}
