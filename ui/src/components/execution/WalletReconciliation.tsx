import { useLayoutEffect, useMemo, useRef } from "react";
import type { ExecutionLedgerEntry } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { formatMonitorAbsoluteFull } from "@/lib/issue-monitor";
import { executionPoints } from "./ExecutionFormat";
import { batchPhase, batchSourceLabel, movements, reconcileEffect, type LedgerIndex } from "./wallet-ledger";

export function Stamp({ value }: { value: string }) {
  return <time dateTime={value} className="font-mono text-xs">{formatMonitorAbsoluteFull(value, { locale: "zh-CN" })}</time>;
}

// Inspect the exact parent in place without replacing the search or assuming
// that every match for an ID (including other children) is the original.
export function OriginalMovement({ original }: { original?: ExecutionLedgerEntry }) {
  if (!original) return <p className="text-muted-foreground">原流水缺失或关联不符，待核对。</p>;
  return (
    <details>
      <summary className="cursor-pointer py-1">追溯原流水 · {movements[original.kind]}</summary>
      <div className="grid gap-1 text-xs text-muted-foreground">
        <span className="select-all font-mono">{original.id}</span>
        <span><span className="font-mono">{executionPoints(original.units)}</span> · <Stamp value={original.createdAt} /></span>
      </div>
    </details>
  );
}

function Points({ units }: { units: bigint | string }) {
  return <span className="font-mono tabular-nums">{executionPoints(units.toString())}</span>;
}

export function WalletReconciliation({ index, effectId, asOf, onBack }: {
  index: LedgerIndex;
  effectId: string;
  asOf: string;
  onBack: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const { groups, summary, issue } = useMemo(() => reconcileEffect(index, effectId), [index, effectId]);
  useLayoutEffect(() => { heading.current?.focus(); }, [effectId]);

  return (
    <section aria-label="动作积分核对">
      <Card className="min-w-0 gap-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 ref={heading} tabIndex={-1} className="font-semibold">动作积分核对</h3>
          <Button type="button" variant="outline" size="sm" onClick={onBack}>返回积分流水</Button>
        </div>
        {groups.length > 0 && <p>动作 <span className="select-all font-mono text-xs">{effectId}</span></p>}
        {summary ? <>
          <div role="status" className="grid gap-2 rounded-md bg-muted p-3">
            <p className="font-medium">
              {summary.net === null ? "净消耗待实结或释放" : <>净消耗 <Points units={summary.net} /></>}
              {summary.reversed > 0n && summary.reversed < summary.settled && " · 部分冲正，仅当前可见"}
            </p>
            <p>未核销预留 <Points units={summary.pending} /></p>
          </div>
          <div className="flex flex-wrap gap-3">
            <span>预留 <Points units={summary.reserved} /></span>
            {summary.settled > 0n && <span>实结 <Points units={summary.settled} /></span>}
            {summary.released > 0n && <span>释放 <Points units={summary.released} /></span>}
            {summary.reversed > 0n && <span>冲正 <Points units={summary.reversed} /></span>}
            {summary.expiredOnReturn > 0n && <span>退回即到期 <Points units={summary.expiredOnReturn} /></span>}
          </div>
        </> : (
          <p role="status" className="rounded-md bg-muted p-3">
            仅当前可见 · 待核对。{issue} 暂无法确认净消耗和未核销预留，请刷新账目或核对原回执。
          </p>
        )}
        <p className="text-xs text-muted-foreground">
          按快照中同一动作的各批次核对，不受列表筛选影响。净消耗为实结减冲正，过期后释放或冲正的积分不再可用。
          积分流水仅记录计量，任务验收请查看有权访问的任务卡。
        </p>
        {groups.map(({ batchId, batch, rows, settled, reversed }) => (
          <section key={batchId} className="grid min-w-0 gap-2">
            <h4 className="font-medium">
              {batch ? <>{batchSourceLabel(batch.source)} · {batchPhase(batch, asOf)}</> : "批次待核对"}
              {summary?.pending === 0n && groups.length > 1 && <> · 本批净消耗 <Points units={settled - reversed} /></>}
            </h4>
            <p className="text-xs text-muted-foreground">批次 <span className="select-all font-mono">{batchId}</span></p>
            <ol className="divide-y">
              {rows.map((row, i) => (
                <li key={index.byId.get(row.id) ? row.id : `${row.id}-${i}`} className="grid min-w-0 gap-1 py-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span>{row.kind === "expire" && index.originals.has(row) ? "退回即到期" : movements[row.kind]}</span>
                    <Points units={row.units} />
                    <Stamp value={row.createdAt} />
                  </div>
                  <p className="text-xs text-muted-foreground">流水 <span className="select-all font-mono">{row.id}</span></p>
                  <OriginalMovement original={index.originals.get(row)} />
                </li>
              ))}
            </ol>
          </section>
        ))}
        {groups.length > 1 && <Button type="button" variant="ghost" onClick={onBack}>返回积分流水</Button>}
      </Card>
    </section>
  );
}
