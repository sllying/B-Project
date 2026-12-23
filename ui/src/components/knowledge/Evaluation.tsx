import { useEffect, useLayoutEffect, useState } from "react";
import type { KnowledgeBoard, KnowledgePreview, KnowledgeResolution } from "@paperclipai/shared";
import { scheduleExecutionDeadline } from "@/components/execution/ExecutionRequests";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { useKnowledge } from "@/hooks/useKnowledge";
import { formatNumber } from "@/lib/utils";
import { confirmation, outcomes, previewDeadline, utcInput, type Controls, type Index, type Row } from "./model";
import { Records, Source, Terms, Time, VersionList } from "./References";

function Clocks({ value }: { value: Pick<KnowledgeResolution, "effectiveAt" | "knownAt"> }) {
  return <div className="flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
    <span>业务时点 <Time value={value.effectiveAt} /></span>
    <span>认知时点 <Time value={value.knownAt} /></span>
  </div>;
}

function Resolution({ index, result, current }: {
  index: Index; result: KnowledgeResolution; current?: boolean;
}) {
  const { status, conflict } = result;
  return (
    <div className="grid min-w-0 gap-2">
      <strong className={status === "allow" ? "font-medium" : "font-medium text-destructive"}>{outcomes[status]}</strong>
      <Clocks value={result} />
      {conflict ? <div className="grid min-w-0 gap-2 rounded-md border p-3">
        <p>该客户、SKU 与单位在数量 {formatNumber(conflict.minQuantity)}–{formatNumber(conflict.maxQuantity)}
          （含两端）有不同结论。{current ? "仅交集内的行暂停正向留档，其他行可继续核对。" : "此时点无法给出一致结论。"}</p>
        <p>请核实以下版本的依据，在来源询价撤销不再适用的版本，或提交明确边界的新提案。</p>
        <Records items={conflict.versions} render={version =>
          <div className="grid min-w-0 gap-1 border-l pl-3" key={version.id}>
            <span className="break-all font-mono text-xs">{version.id}</span>
            <Terms rule={version} index={index} />
          </div>} />
      </div> : <VersionList ids={result.versionIds} index={index} />}
      {current && status !== "allow" && status !== "conflict" &&
        <p>本行不能正向留档，请由有权人员核实来源和规则。</p>}
    </div>
  );
}

export function History({ index }: { index: Index }) {
  const { decisions, moreDecisions } = index.board;
  if (!decisions.length) return <p>当前未见本单内部留档。请先按签验行核对当下规则。</p>;
  return <Records items={decisions} more={moreDecisions} render={entry =>
    <article key={entry.id} className="grid min-w-0 gap-2 border-t pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={entry.impact === "unchanged" ? "outline" : "secondary"}>
          {{ unchanged: "依据一致", changed: "结论或命中版本已变化", manual: "需人工核实" }[entry.impact]}
        </Badge>
        <span className="break-all font-mono text-xs">{entry.id}</span>
      </div>
      <Source index={index} source={entry.source} />
      <div className="grid min-w-0 gap-3 @2xl:grid-cols-2">
        <div className="grid min-w-0 content-start gap-2">
          <h3 className="font-medium">原留档 · {outcomes.allow}</h3>
          <Clocks value={entry} />
          {entry.versionIds.length ? <VersionList ids={entry.versionIds} index={index} /> : <p>原依据当前不可完整查看。</p>}
        </div>
        <div className="grid min-w-0 content-start gap-2">
          <h3 className="font-medium">按当下认知回看同一业务时点</h3>
          <Resolution index={index} result={entry.reassessment} />
        </div>
      </div>
      {entry.impact !== "unchanged" && <p>原留档保持不变。请核实补录、撤销或权限变化对后续工作有无影响，再重新核对。</p>}
    </article>} />;
}

type Result = { board: KnowledgeBoard; value: KnowledgePreview };
export type HistoryDates = { effective?: string; known?: string };

export function Evaluation({ index, row, run, disabled, preview, dates, onDates, onPreviewChange, proposalOpen }: Controls & {
  row: Row; preview: ReturnType<typeof useKnowledge>["preview"];
  dates?: HistoryDates; onDates: (dates: HistoryDates) => void;
  onPreviewChange: (active: boolean) => void; proposalOpen: boolean;
}) {
  const { board } = index;
  const [present, setPresent] = useState<Result | null>(null);
  const [past, setPast] = useState<Result | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState("");
  const ref = { quoteId: row.quoteId, lineId: row.lineId, lineVersion: row.lineVersion };
  const current = present?.board === board ? present.value : null;
  const history = past?.board === board ? past.value : null;
  const confirm = current && confirmation(board, row, current);
  const hasPreview = !!(current || history);
  useLayoutEffect(() => {
    if (!hasPreview) return;
    onPreviewChange(true);
    return () => onPreviewChange(false);
  }, [hasPreview, onPreviewChange]);

  // The board is a fresh server projection on every authorization check.
  // Never reuse a hidden preview or its digest after that check.
  useEffect(() => {
    if (!current && !history) return;
    const deadline = Math.min(...[current, history].map(value => value ? previewDeadline(value) : Infinity));
    return scheduleExecutionDeadline(deadline, () => {
      setPresent(null);
      setPast(null);
      setConfirming(false);
      setError("预览已到期，请重新核对。");
    });
  }, [current, history]);

  return (
    <div className="grid min-w-0 gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" disabled={disabled} onClick={() => {
          setPresent(null);
          setConfirming(false);
          setError("");
          preview({ ...ref, mode: "current" }, value => setPresent({ board, value }));
        }}>核对当下规则</Button>
        <span className="text-muted-foreground">按本行签验数量核对。刷新后须重新预览。</span>
      </div>
      <details className="min-w-0" onToggle={event => {
        if (!event.currentTarget.open) { setPast(null); setError(""); }
      }}>
        <summary className="cursor-pointer">指定历史时点（只读）</summary>
        <form className="mt-2 grid min-w-0 items-end gap-2 @2xl:grid-cols-3" onChange={() => {
          setPast(null);
          setError("");
        }} onSubmit={event => {
          event.preventDefault();
          setPast(null);
          setConfirming(false);
          const data = new FormData(event.currentTarget);
          const effectiveAt = utcInput(String(data.get("effective")));
          const knownAt = utcInput(String(data.get("known")));
          if (!effectiveAt || !knownAt) { setError("请填写完整的历史业务时点和认知时点。"); return; }
          setError("");
          preview({ ...ref, mode: "historical", effectiveAt, knownAt }, value => setPast({ board, value }));
        }}>
          <label className="grid min-w-0 gap-1">业务时点（UTC）
            <Input required type="datetime-local" step="0.001" name="effective" disabled={disabled}
              defaultValue={dates?.effective} onChange={event => onDates({ ...dates, effective: event.target.value })} />
          </label>
          <label className="grid min-w-0 gap-1">当时的系统认知时点（UTC）
            <Input required type="datetime-local" step="0.001" name="known" disabled={disabled}
              defaultValue={dates?.known} onChange={event => onDates({ ...dates, known: event.target.value })} />
          </label>
          <Button type="submit" variant="outline" disabled={disabled}>回看历史规则</Button>
        </form>
      </details>
      {error && <p role="alert">{error}</p>}
      {((present && !current) || (past && !history)) && <p role="status">规则工作台已刷新，请重新核对所需时点。</p>}
      {(current || history) && <div className="grid min-w-0 gap-3 @2xl:grid-cols-2" aria-live="polite">
        {current && <div className="grid min-w-0 content-start gap-2 rounded-md bg-muted p-3">
          <h3 className="font-medium">当下核对</h3>
          <Resolution index={index} result={current} current />
          {confirm && !confirming && <Button type="button" variant="outline" disabled={disabled}
            onClick={() => setConfirming(true)}>核实并留档</Button>}
          {confirm && confirming && <>
            <p>仅记录当下核对结论及命中版本。保存前将重新验证授权、签验依据和规则。</p>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button type="button" variant="ghost" onClick={() => setConfirming(false)}>取消</Button>
              <Button type="button" disabled={disabled} onClick={() => {
                if (proposalOpen && !window.confirm("留档会清除本行未提交的提案。继续留档？")) return;
                const input = confirmation(board, row, current);
                setPresent(null);
                setConfirming(false);
                if (input) run(input);
                else setError("预览已失效，请重新核对。");
              }}>确认内部留档</Button>
            </div>
          </>}
        </div>}
        {history && <div className="grid min-w-0 content-start gap-2 rounded-md border p-3">
          <h3 className="font-medium">历史回看 · 仅供比对</h3>
          <Resolution index={index} result={history} />
        </div>}
      </div>}
    </div>
  );
}
