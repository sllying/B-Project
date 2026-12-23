import { useState, type ReactNode } from "react";
import type { KnowledgeCandidate, KnowledgeSource, KnowledgeVersion } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { Link } from "@/lib/router";
import { formatNumber } from "@/lib/utils";
import { localRow, outcomes, rowLabel, type Index } from "./model";

export function Time({ value }: { value: string }) {
  // Preserve milliseconds at both ends of a half-open interval.
  return <time className="font-mono text-xs" dateTime={value}>
    {value.replace("T", " ").replace(/(\.000)?Z$/, " UTC")}
  </time>;
}

export function Source({ index, source }: { index: Index; source: KnowledgeSource }) {
  if (source.quoteId !== index.board.quoteId) return (
    <div className="grid min-w-0 gap-1 break-all">
      <Link className="underline" to={"/quotes/" + source.quoteId}>
        到来源询价 <span className="font-mono">{source.quoteId}</span> 重新核权
      </Link>
      <p className="font-mono text-xs text-muted-foreground">签验行 {source.lineId} · 版本 {source.lineVersion}</p>
    </div>
  );
  const row = localRow(index, source);
  if (!row) return <p>原签验依据已不可核实，请刷新询价。</p>;
  return (
    <div className="grid min-w-0 gap-1">
      <p className="break-all"><span className="font-mono">{rowLabel(row)} · {row.sku}</span>
        {" · "}{formatNumber(row.quantity)} {row.unit} · 签验行版本 {row.lineVersion}</p>
      <details className="min-w-0 text-xs text-muted-foreground">
        <summary className="cursor-pointer">核对证据引用</summary>
        <div className="mt-1 grid gap-1 break-all">
          <p>询价 <span className="font-mono">{source.quoteId}</span></p>
          <p>签验行 <span className="font-mono">{source.lineId}</span></p>
          <p>证据版本摘要 <span className="font-mono">{source.evidenceVersionDigest}</span></p>
          <p>证据摘要 <span className="font-mono">{source.evidenceDigest}</span></p>
          <p>请在本页询价明细按行号核实原件与版本。</p>
        </div>
      </details>
    </div>
  );
}

export function Terms({ index, rule }: { index: Index; rule: KnowledgeCandidate | KnowledgeVersion }) {
  return (
    <div className="grid min-w-0 gap-1">
      <Source index={index} source={rule.source} />
      <p>{rule.customerScope === "source" ? "仅来源客户" : "全部客户"} · 数量 {formatNumber(rule.minQuantity)}
        –{formatNumber(rule.maxQuantity)}（含两端） · {outcomes[rule.outcome]}</p>
      <p>业务有效　<Time value={rule.effectiveFrom} /> 至 {rule.effectiveUntil ? <Time value={rule.effectiveUntil} /> : "长期"}</p>
      {"knownFrom" in rule && <p>系统认知　<Time value={rule.knownFrom} />{rule.knownUntil
        ? <> 至 <Time value={rule.knownUntil} /></> : " 起，尚未撤销"}</p>}
      {rule.supersedesVersionId && <p className="break-all">仅在交集内替代版本 <span className="font-mono">{rule.supersedesVersionId}</span></p>}
    </div>
  );
}

export function Records<T>({ items, render, more = false }: {
  items: readonly T[]; render: (item: T) => ReactNode; more?: boolean;
}) {
  const size = 8;
  const [offset, setOffset] = useState(0);
  const start = offset < items.length ? offset : 0;
  return (
    <div className="grid min-w-0 gap-3">
      {items.slice(start, start + size).map(render)}
      {items.length > size && <div className="flex flex-wrap items-center justify-between gap-2">
        <Button size="sm" variant="outline" type="button" disabled={!start}
          onClick={() => setOffset(start - size)}>上一页</Button>
        <span>{start + 1}–{Math.min(items.length, start + size)} / {items.length}</span>
        <Button size="sm" variant="outline" type="button" disabled={start + size >= items.length}
          onClick={() => setOffset(start + size)}>下一页</Button>
      </div>}
      {more && <p className="text-muted-foreground">这里只列出部分获权记录。预览由服务端按完整适用规则核对。</p>}
    </div>
  );
}

export function VersionList({ index, ids }: { index: Index; ids: string[] }) {
  if (!ids.length) return null;
  return <details className="min-w-0">
    <summary className="cursor-pointer">命中 {ids.length} 个版本</summary>
    <Records items={ids} render={id => {
      const rule = index.versions.get(id);
      return <div key={id} className="mt-2 grid min-w-0 gap-1 border-l pl-3">
        <span className="break-all font-mono text-xs">{id}</span>
        {rule ? <Terms index={index} rule={rule} /> : <p>该版本未列入当前可见摘要。</p>}
      </div>;
    }} />
  </details>;
}
