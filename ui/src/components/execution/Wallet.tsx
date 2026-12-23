import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ExecutionBoard, ExecutionLedgerEntry, ExecutionWallet } from "@paperclipai/shared";
import { TabFilters } from "@/components/TabBar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import type { ExecutionBoardProps } from "@/hooks/useExecution";
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy";
import { executionPoints } from "./ExecutionFormat";
import { OriginalMovement, Stamp, WalletReconciliation } from "./WalletReconciliation";
import {
  batchPhase, batchSourceLabel, cancellationPolicyLabel, canReadWallet, indexLedger, ledgerView, movements,
  type Batch, type LedgerFilter,
} from "./wallet-ledger";

function Balances({ balance }: { balance: Omit<ExecutionWallet, "batches"> }) {
  return (
    <dl className="grid grid-cols-2 gap-3 @2xl:grid-cols-5">
      {[
        ["可用", balance.availableUnits], ["已预留", balance.heldUnits], ["净消耗", balance.spentUnits],
        ["已过期", balance.expiredUnits], ["累计发放", balance.issuedUnits],
      ].map(([label, units]) => (
        <div key={label}>
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className="font-mono tabular-nums">{executionPoints(units)}</dd>
        </div>
      ))}
    </dl>
  );
}

function Batches({ batches, asOf, lookup, covered }: {
  batches: Batch[];
  asOf: string;
  lookup: (id: string) => void;
  covered: ReadonlySet<string>;
}) {
  const [limit, setLimit] = useState(4);
  if (!batches.length) return <p className="text-muted-foreground">暂无积分批次。</p>;
  return (
    <div className="grid min-w-0 gap-2">
      <h4 className="font-medium">积分批次 · {batches.length}</h4>
      <p className="text-xs text-muted-foreground">
        同一用途优先使用先到期的批次。到期未用部分计入已过期，过期后释放或冲正的积分不再可用。
      </p>
      <div className="divide-y">
        {batches.slice(0, limit).map(batch => (
          <details key={batch.id}>
            <summary className="cursor-pointer py-3">
              <span className="font-medium">{batchSourceLabel(batch.source)}</span>{" "}
              <Badge variant="outline">{batchPhase(batch, asOf)}</Badge>{" "}
              可用 <span className="font-mono">{executionPoints(batch.availableUnits)}</span>
              <span className="block text-muted-foreground">到期 <Stamp value={batch.expiresAt} /></span>
            </summary>
            <div className="grid min-w-0 gap-3 pb-3">
              <p>批次编号 <span className="font-mono text-xs">{batch.id}</span></p>
              <p>生效 <Stamp value={batch.validFrom} /> · 用于任务风险与下一步建议</p>
              <Balances balance={batch} />
              <p>退订处理 · {cancellationPolicyLabel(batch.cancellationPolicy)}</p>
              {covered.has(batch.id) ? (
                <div><Button type="button" variant="outline" size="sm" onClick={() => lookup(batch.id)}>查看本批流水</Button></div>
              ) : <p className="text-muted-foreground">当前流水未覆盖本批次。</p>}
            </div>
          </details>
        ))}
      </div>
      {limit < batches.length && <Button type="button" variant="ghost" onClick={() => setLimit(limit + 10)}>查看更多批次</Button>}
    </div>
  );
}

function LedgerRow({ row, batch, original, inspect }: {
  row: ExecutionLedgerEntry;
  batch?: Batch;
  original?: ExecutionLedgerEntry;
  inspect: (id: string, trigger: HTMLButtonElement) => void;
}) {
  const { effectId, originalId } = row;
  return (
    <details>
      <summary className="cursor-pointer py-3">
        <span className="font-medium">{movements[row.kind]}</span>{" "}
        <span className="font-mono tabular-nums">{executionPoints(row.units)}</span>{" "}
        <span className="text-muted-foreground"><Stamp value={row.createdAt} /></span>
        {batch && <span className="block text-xs text-muted-foreground">{batchSourceLabel(batch.source)}</span>}
      </summary>
      <div className="grid min-w-0 gap-3 pb-3">
        <dl className="grid gap-1 text-xs">
          {[
            ["流水", row.id], ["原流水", originalId], ["动作", effectId],
            ["回执", row.receiptId], ["调用", row.invocationId], ["批次", row.batchId],
          ].map(([label, id]) => id && (
            <div key={label} className="flex flex-wrap gap-2">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="select-all font-mono">{id}</dd>
            </div>
          ))}
        </dl>
        {batch && <>
          <p>本批截至快照的余额</p>
          <Balances balance={batch} />
        </>}
        <div className="flex flex-wrap items-center gap-2">
          {effectId && <Button type="button" variant="outline" size="sm"
            onClick={event => inspect(effectId, event.currentTarget)}>核对动作流水</Button>}
          {row.kind !== "grant" && <OriginalMovement original={original} />}
        </div>
      </div>
    </details>
  );
}

function WalletContents({ board, wallet }: { board: ExecutionBoard; wallet: ExecutionWallet }) {
  const { ledger, ledgerTruncated, asOf } = board;
  const search = useRef<HTMLInputElement>(null);
  const returnTo = useRef<HTMLButtonElement>(null);
  const [effectId, setEffectId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<LedgerFilter>("all");
  const [limit, setLimit] = useState(10);
  const index = useMemo(() => indexLedger(ledger, wallet, ledgerTruncated), [ledger, wallet, ledgerTruncated]);
  const { pending } = index;
  const covered = useMemo(() => new Set(ledger.map(row => row.batchId)), [ledger]);
  const { entries, totals } = useMemo(() => ledgerView(ledger, query, filter), [ledger, query, filter]);

  function inspect(id: string, trigger: HTMLButtonElement) {
    returnTo.current = trigger;
    setEffectId(id);
  }

  useLayoutEffect(() => {
    if (effectId || !returnTo.current) return;
    const trigger = returnTo.current;
    returnTo.current = null;
    (trigger.isConnected ? trigger : search.current)?.focus();
  }, [effectId]);

  function lookup(id: string) {
    setQuery(id);
    setFilter("all");
    setLimit(10);
    search.current?.focus();
  }

  // Local navigation can re-render this subtree before the panel's access
  // deadline refresh has reached Wallet.
  if (!canReadWallet(board, Date.now())) return null;
  return (
    <>
      {effectId && <WalletReconciliation index={index} effectId={effectId} asOf={asOf} onBack={() => setEffectId(null)} />}
      <Card hidden={!!effectId} className="min-w-0 gap-3 p-4">
        <h3 className="font-semibold">企业积分钱包</h3>
        <Balances balance={wallet} />
        {wallet.heldUnits !== "0" && <div className="grid min-w-0 gap-2 rounded-md bg-muted p-3">
          <p>预留可能包含处理中或待核实的调用。请在有权查看的任务卡核对结果和期限，结果未明时请勿重复发起。</p>
          {pending ? (
            <details>
              <summary className="cursor-pointer py-2 font-medium">未结预留 · {pending.size} 个动作</summary>
              <ul className="divide-y">
                {Array.from(pending, ([id, units]) => (
                  <li key={id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                    <span className="select-all font-mono text-xs">{id}</span>
                    <span className="font-mono">{executionPoints(units.toString())}</span>
                    <Button type="button" variant="outline" size="sm"
                      onClick={event => inspect(id, event.currentTarget)}>核对动作流水</Button>
                  </li>
                ))}
              </ul>
            </details>
          ) : <p>当前流水不足以按动作核对全部预留。</p>}
        </div>}
        <p className="text-xs text-muted-foreground">
          余额按快照累计，净消耗已扣除冲正。到期余额按期限更新，相关流水可能稍后入账。时间按本机时区显示。
        </p>
        <Batches batches={wallet.batches} asOf={asOf} lookup={lookup} covered={covered} />
      </Card>
      <Card hidden={!!effectId} className="min-w-0 gap-3 p-4">
        <h3 className="font-semibold">积分流水</h3>
        {ledgerTruncated && <p role="status" className="rounded-md bg-muted p-3">
          仅显示最近 {ledger.length} 条流水。筛选和小计只覆盖这些记录，较早的原流水或分摊可能未列出。
        </p>}
        {!ledger.length ? <p className="text-muted-foreground">当前没有可见的积分流水。</p> : <>
          <p className="text-muted-foreground">按任务卡上的动作、回执或调用编号查找，展开流水即可核对本次扣点和各批次分摊。</p>
          <div className="flex min-w-0 items-center gap-2">
            <Input ref={search} type="search" autoComplete="off" spellCheck={false} value={query}
              aria-label="按动作、回执、调用、批次或流水编号筛选" placeholder="查找编号"
              onChange={event => { setQuery(event.target.value); setLimit(10); }} />
            {(query || filter !== "all") && <Button type="button" variant="outline" onClick={() => lookup("")}>清除筛选</Button>}
          </div>
          <TabFilters<LedgerFilter> label="流水范围" value={filter} items={[
            { value: "all", label: "全部流水" },
            { value: "reverse", label: "冲正" },
          ]} onValueChange={next => { setFilter(next); setLimit(10); }} />
          <div role="status" className="flex flex-wrap gap-2 text-xs text-muted-foreground">
            {entries.length ? <span>匹配 {entries.length} 条 · 各类发生额</span> : <span>当前范围内没有匹配的流水。</span>}
            {Array.from(totals, ([kind, units]) => (
              <span key={kind}>{movements[kind]} <span className="font-mono">{executionPoints(units.toString())}</span></span>
            ))}
          </div>
          <div className="divide-y">
            {entries.slice(0, limit).map((row, i) => (
              <LedgerRow key={index.byId.get(row.id) ? row.id : `${row.id}-${i}`} row={row} batch={index.batches.get(row.batchId)}
                original={index.originals.get(row)} inspect={inspect} />
            ))}
          </div>
          {entries.length > limit && <Button type="button" variant="ghost" onClick={() => setLimit(limit + 10)}>查看更多流水</Button>}
        </>}
        <p className="text-xs text-muted-foreground">
          企业按积分结算，查账和基础交接不扣点。迟到账单不会再次扣点。任务验收以任务卡签收记录为准。
        </p>
      </Card>
    </>
  );
}

export function Wallet({ board }: ExecutionBoardProps) {
  if (!canReadWallet(board, Date.now())) return null;
  return (
    <section aria-label="企业积分与对账" className={`${ANALYTICS_NO_CAPTURE_CLASS} @container grid min-w-0 gap-4 text-sm wrap-anywhere`}>
      {board.wallet ? (
        <WalletContents key={JSON.stringify([board.companyId, board.userId, board.viewerRevision])}
          board={board} wallet={board.wallet} />
      ) : (
        <Card className="min-w-0 gap-3 p-4">
          <h3 className="font-semibold">企业积分钱包</h3>
          <p>暂无可核对的钱包。请联系运营核对开通情况，仍可继续人工交接。</p>
        </Card>
      )}
    </section>
  );
}
