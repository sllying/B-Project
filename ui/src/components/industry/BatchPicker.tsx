import { useMemo, useState } from "react";
import type { IndustryQuoteLine } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { linePageSize } from "@/lib/quote-import";
import { QuoteLinePager } from "./QuoteImportPreview";
import { emptyDocument } from "./BatchDocumentFields";
import { BatchLineFields, BatchSource, documentHint } from "./BatchLineFields";
import { batchLimit, pasteSelections, type Selection, type SourceIndex, type inspectSelection } from "./batch-lines";

type Props = {
  lines: IndustryQuoteLine[];
  index: SourceIndex;
  drafts: Selection;
  report: ReturnType<typeof inspectSelection>;
  change: (drafts: Selection) => void;
  paste: string;
  setPaste: (text: string) => void;
};

export function BatchPicker({ lines, index, drafts, report, change, paste, setPaste }: Props) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [page, setPage] = useState(0);
  const [notice, setNotice] = useState("");
  const results = useMemo(() => {
    const term = query.trim().toLowerCase();
    return !term ? lines : lines.filter(line =>
      [String(line.lineNo), line.originalSku, line.sku, line.source.source].some(value => value?.toLowerCase().includes(term)));
  }, [lines, query]);
  const filtered = useMemo(() => filter === "all" ? results : results.filter(({ lineId }) =>
    filter === "selected" ? drafts.has(lineId) : report.errors.has(lineId) || report.warnings.has(lineId)),
  [results, filter, drafts, report]);
  const current = Math.max(0, Math.min(page, Math.ceil(filtered.length / linePageSize) - 1));
  const visible = filtered.slice(current * linePageSize, (current + 1) * linePageSize);
  const available = visible.filter(({ lineId }) => !drafts.has(lineId) &&
    !index.held.has(lineId) && (index.remaining.get(lineId) ?? 0) > 0);

  function select(rows: IndustryQuoteLine[]) {
    const next = new Map(drafts);
    for (const { lineId, lineVersion, originalSku } of rows) {
      next.set(lineId, {
        lineVersion, originalSku: originalSku ?? "", quantity: String(index.remaining.get(lineId)),
        document: emptyDocument(), outcome: "",
      });
    }
    change(next);
  }

  function showSelected() {
    setPage(0);
    setQuery("");
    setFilter("selected");
  }

  function fill() {
    try {
      const next = pasteSelections(paste, drafts, index);
      setNotice(`已追加 ${next.size - drafts.size} 行，请逐行核对匹配结果。`);
      setPaste("");
      change(next);
      showSelected();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "无法匹配，未写入任何行。");
    }
  }

  return <section className="grid min-w-0 gap-3">
    <h3 className="font-medium">选择已签明细 · 共 {lines.length} 行</h3>
    <p className="text-muted-foreground">{documentHint}</p>
    <details className="min-w-0">
      <summary className="cursor-pointer">批量粘贴已有凭证{paste && "（尚未填入）"}</summary>
      <div className="grid min-w-0 gap-2 py-2">
        <label className="grid min-w-0 gap-1">
          每行依次填写询价行号、数量、系统代号、单号、行位、来源编号、凭证版本、外部结果（已发生或未知），第九列可补原品号。
          <Textarea className="max-h-48 overflow-auto font-mono" value={paste}
            onChange={event => { setNotice(""); setPaste(event.target.value); }} />
        </label>
        <p className="text-xs text-muted-foreground">从表格复制，无表头，用制表符或逗号分列。按本单行号追加，已选行不会覆盖。任何一行有误，整次不填入。</p>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button type="button" variant="ghost" onClick={() => { setNotice(""); setPaste(""); }}>清空粘贴区</Button>
          <Button type="button" variant="outline" disabled={!paste} onClick={fill}>匹配并追加</Button>
        </div>
        {notice && <p role="status">{notice}</p>}
      </div>
    </details>
    <div className="grid min-w-0 gap-2 @lg:grid-cols-2">
      <Input type="search" aria-label="搜索已签明细" placeholder="查行号、品号、SKU 或来源" value={query}
        onChange={event => { setQuery(event.target.value); setPage(0); }} />
      <NativeSelect className="min-w-0 text-base md:text-sm" aria-label="明细范围" value={filter}
        onChange={event => { setFilter(event.target.value); setPage(0); }}>
        <option value="all">全部已签行</option>
        <option value="selected">仅已选</option>
        <option value="issues">仅待补或有疑点</option>
      </NativeSelect>
    </div>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span>匹配 {filtered.length} 行 · 每批最多 {batchLimit} 行</span>
      {filter === "all" && <Button type="button" size="sm" variant="outline"
        disabled={!available.length || drafts.size + available.length > batchLimit} onClick={() => select(available)}>
        加入本页可选行（{available.length}）
      </Button>}
    </div>
    <QuoteLinePager count={filtered.length} page={current} onPage={setPage}
      onJump={offset => setPage(Math.floor(offset / linePageSize))} />
    <div className="min-w-0 divide-y divide-border">
      {visible.map(line => {
        const { lineId } = line;
        const draft = drafts.get(lineId);
        const remaining = index.remaining.get(lineId) ?? 0;
        const held = index.held.has(lineId);
        return <fieldset key={lineId} aria-label={`询价第 ${line.lineNo} 行`} className="grid min-w-0 gap-2 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <BatchSource line={line} remaining={remaining} />
            {draft ? <Button type="button" variant="ghost" size="sm" onClick={() => {
              const next = new Map(drafts);
              next.delete(lineId);
              change(next);
            }}>移除本行填写</Button>
              : held || remaining <= 0 ? <span className="text-muted-foreground">{held ? "先核实挂起行" : "无可用余量"}</span>
              : <Button type="button" variant="outline" size="sm" disabled={drafts.size >= batchLimit}
                  onClick={() => select([line])}>加入本批</Button>}
          </div>
          {draft && <BatchLineFields draft={draft} line={line} change={next => change(new Map(drafts).set(lineId, next))}
            error={report.errors.get(lineId)} warning={report.warnings.get(lineId)} />}
        </fieldset>;
      })}
    </div>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="tabular-nums">
        已选 {drafts.size} · 待补 {report.errors.size} · 疑点 {report.warnings.size}（含重复 {report.duplicates}）· 未知 {report.unknown}
      </span>
      <Button type="button" variant="outline" size="sm" onClick={showSelected}>查看全部已选</Button>
    </div>
  </section>;
}
