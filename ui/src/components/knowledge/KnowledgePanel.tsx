import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronUp, RefreshCw } from "lucide-react";
import { currentAccess, type KnowledgeTarget } from "@/api/knowledge";
import { scheduleExecutionDeadline } from "@/components/execution/ExecutionRequests";
import { PageTabBar } from "@/components/PageTabBar";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { useKnowledge } from "@/hooks/useKnowledge";
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy";
import { Evaluation, History, type HistoryDates } from "./Evaluation";
import { Candidates, Proposal, Versions, type ProposalDraft } from "./Governance";
import { KnowledgeWaiting } from "./KnowledgeWaiting";
import { actions } from "./model";
import { Source, Time } from "./References";
import { allRows, ReviewQueue, type ReviewFilter } from "./ReviewQueue";

type Scoped = { scope: string; accessExpiresAt: string | null };
type Draft = Scoped & { proposal?: ProposalDraft; dates?: HistoryDates };

export default function KnowledgePanel({ close, suspended = false, ...target }: KnowledgeTarget & {
  close: () => void; suspended?: boolean;
}) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const discardDraft = useCallback(() => setDraft(null), []);
  const session = useKnowledge(target, suspended, discardDraft);
  const { index, attempt, busy, pending, notice, unresolved, run } = session;
  const [tab, select] = useState("line");
  const [selected, setSelected] = useState<(Scoped & { id: string }) | null>(null);
  const [filter, setFilter] = useState<(Scoped & ReviewFilter) | null>(null);
  const [hasPreview, setHasPreview] = useState(false);
  const feedback = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (notice || (unresolved && !pending)) feedback.current?.scrollIntoView?.({ block: "nearest" });
  }, [notice, unresolved, attempt, pending]);
  const board = index && currentAccess(index.board) ? index.board : undefined;
  // Keep filters across the same viewer's post-write board reload. Structured
  // form inputs additionally require the original signed source. Previews and
  // confirmation controls stay with the mounted editor.
  const view = board && JSON.stringify([board.companyId, target.userId, board.viewerRevision, board.canManage,
    board.accessExpiresAt, board.issueId, board.quoteId, board.quoteVersion]);
  const row = index?.lines.get(selected && selected.scope === view ? selected.id : board?.lines[0]?.lineId ?? "");
  const scope = view && row && JSON.stringify([view, row.lineId, row.lineVersion,
    row.evidenceVersionDigest, row.evidenceDigest]);
  const resumed = draft && draft.scope === scope && currentAccess(draft) ? draft : null;
  useLayoutEffect(() => {
    if (board && draft && !resumed) discardDraft();
    if (board && selected && selected.scope !== view) setSelected(null);
    if (filter && (suspended || session.error || (board && filter.scope !== view))) setFilter(null);
  }, [board, draft, resumed, discardDraft, selected, filter, suspended, session.error, view]);
  const expiry = draft?.accessExpiresAt ?? filter?.accessExpiresAt ?? selected?.accessExpiresAt;
  useEffect(() => {
    if (expiry) return scheduleExecutionDeadline(Date.parse(expiry), () => {
      discardDraft();
      setFilter(null);
      setSelected(null);
    });
  }, [expiry, discardDraft]);
  function edit(changes: Pick<Draft, "proposal" | "dates">) {
    if (!scope || !board || busy || unresolved) return;
    setDraft({ ...resumed, ...changes, scope, accessExpiresAt: board.accessExpiresAt });
  }
  function filterRows(next: ReviewFilter) {
    if (!board?.canManage || !view || busy || unresolved || !currentAccess(board)) return;
    setFilter({ ...next, scope: view, accessExpiresAt: board.accessExpiresAt });
  }
  function canLeave() {
    if (!board || !currentAccess(board)) return true;
    const dates = resumed?.dates;
    const lost = [
      resumed?.proposal && "未提交的提案",
      (dates?.effective || dates?.known) && "历史时点输入",
      hasPreview && "预览",
    ].filter(Boolean);
    return !lost.length || window.confirm(`离开本行会清除${lost.join("、")}。继续离开？`);
  }
  function selectRow(id: string) {
    if (busy || unresolved || !view || !board || !index?.lines.has(id) || id === row?.lineId || !currentAccess(board)) return;
    if (!canLeave()) return;
    discardDraft();
    setSelected({ id, scope: view, accessExpiresAt: board.accessExpiresAt });
  }
  if (suspended) return null;
  const review = board?.canManage ? board.candidates.filter(c => c.canReview).length : 0;
  const impacts = board?.canManage ? board.decisions.filter(d => d.impact !== "unchanged").length : 0;
  const tabs = [
    { value: "line", label: board?.canManage ? "逐行核对" : "提出规则" },
    { value: "candidates", label: review ? "待复核 " + review : "提案记录" },
    { value: "versions", label: "版本记录" },
    ...(board?.canManage ? [{ value: "history", label: impacts ? "留档影响 " + impacts + " 条" : "留档回看" }] : []),
  ];
  const active = tabs.some(item => item.value === tab) ? tab : "line";
  const switchTab = (next: string) => {
    if (!pending && next !== active && canLeave()) { discardDraft(); select(next); }
  };
  return (
    <div className={`${ANALYTICS_NO_CAPTURE_CLASS} @container grid min-w-0 gap-3 rounded-lg border p-3`}>
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="mr-auto font-semibold">采购承诺前核对</h2>
        <Button type="button" variant="ghost" size="icon-sm" aria-label="重新核对权限和规则"
          disabled={pending || (busy && !session.error)} onClick={session.refresh}><RefreshCw /></Button>
        <Button type="button" variant="ghost" size="sm" aria-expanded disabled={unresolved || pending}
          onClick={() => { if (canLeave()) close(); }}>
          收起<ChevronUp />
        </Button>
      </div>
      <p className="text-muted-foreground">仅供内部参考，不授权下单、付款、放行或外发。已有凭证、到料与对账仍可在采购跟办登记。</p>
      {session.error ? <p role="alert" className="text-destructive">{session.error}</p>
        : !index && <p role="status">正在核实本人权限和签验依据…</p>}
      {unresolved && !attempt && <div ref={feedback}><KnowledgeWaiting scope={target} /></div>}
      {index && board && <>
        <div className="grid min-w-0 gap-1 text-xs text-muted-foreground">
          <p>已核实本单验收权 · {board.canManage ? "公司所有者，可复核他人提案并留档" : "可提案并查看本人在本单的处理结果"}
            {board.accessExpiresAt && <> · 授权至 <Time value={board.accessExpiresAt} /></>}</p>
          <p>时间均为 UTC，开始时刻包含在内，结束时刻不含在内。</p>
        </div>
        {(attempt || notice || pending) && <div ref={feedback} className="grid min-w-0 gap-2 rounded-md bg-muted p-3">
          {pending && <p role="status">正在核对，请稍候…</p>}
          {notice && <p className="break-all" role={notice.error ? "alert" : "status"}>{notice.message}</p>}
          {attempt && !pending && <>
            <p role="alert">{actions[attempt.input.action]}结果待确认。只查原回执，不会重发。请在刷新、关闭、切换公司或账号前完成核对。</p>
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" type="button" variant="outline" disabled={busy} onClick={session.lookup}>只读核对原回执</Button>
              {attempt.checked && <Button size="sm" type="button" variant="ghost" disabled={busy}
                onClick={session.discard}>已人工核对，结束查询</Button>}
            </div>
          </>}
        </div>}
        <Tabs key={board.viewerRevision} className="min-w-0 gap-3" value={active} onValueChange={switchTab}>
          <PageTabBar items={tabs} ariaLabel="采购核对事项" align="start" value={active} onValueChange={switchTab} />
          <TabsContent value="line" className="grid min-w-0 gap-3">
            {!unresolved && (board.lines.length ? <ReviewQueue index={index} row={row} disabled={busy}
              filter={filter && filter.scope === view ? filter : allRows} onFilter={filterRows} onSelect={selectRow}>
              {row && <div key={scope} className="grid min-w-0 gap-3">
                <Source index={index} source={row} />
                {board.canManage && <Evaluation row={row} index={index} run={run}
                  onPreviewChange={setHasPreview} proposalOpen={!!resumed?.proposal}
                  dates={resumed?.dates} onDates={dates => edit({ dates })}
                  disabled={busy} preview={session.preview} />}
                <Proposal row={row} index={index} disabled={busy} run={run}
                  draft={resumed?.proposal} onDraft={proposal => edit({ proposal })} />
              </div>}
            </ReviewQueue> : <p>暂无可核对的签验行，请刷新询价核实权限与签验状态。</p>)}
          </TabsContent>
          <TabsContent value="candidates" className="min-w-0">
            <Candidates index={index} disabled={busy || unresolved} run={run} />
          </TabsContent>
          <TabsContent value="versions" className="min-w-0">
            <Versions index={index} disabled={busy || unresolved} run={run} />
          </TabsContent>
          {board.canManage && <TabsContent value="history" className="min-w-0">
            <History index={index} />
          </TabsContent>}
        </Tabs>
      </>}
    </div>
  );
}
