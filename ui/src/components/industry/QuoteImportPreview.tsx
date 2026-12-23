import { useMemo, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  applyQuoteEdits, canApplySku, checkConflicts, draftPrefixBytes, linePageSize, previewEntry, previewLinesBytes,
  previewQuoteBytes, quoteSizeError, skuGroup, sourceLabel, visibleQuotePage, type QuoteDraft,
} from "@/lib/quote-import";

// Buffer at most one visible page. Typing never clones the full list or
// invalidates the batch indexes. Navigation and explicit actions flush edits.
export function useQuotePage<T>(initial: () => T[]) {
  const [rows, setRows] = useState(initial);
  const [page, setPage] = useState(0);
  const [changes, setChanges] = useState(() => new Map<number, T>());
  const start = page * linePageSize;
  const visible = visibleQuotePage(rows, start, changes);
  function edit(index: number, value: T) {
    setChanges(previous => new Map(previous).set(index, value));
  }
  function current() {
    return applyQuoteEdits(rows, changes);
  }
  function replace(next: T[], nextPage = page) {
    setRows(next);
    setPage(nextPage);
    setChanges(new Map());
  }
  function visit(nextPage: number) {
    replace(current(), nextPage);
  }
  return { rows, page, visible, start, dirty: changes.size > 0, edit, current, replace, visit };
}

export function QuoteLinePager({ page, count, onPage, onJump }: {
  page: number; count: number; onPage: (page: number) => void; onJump: (index: number) => void;
}) {
  const [target, setTarget] = useState("");
  const pages = Math.ceil(count / linePageSize);
  if (pages <= 1) return null;
  const canJump = /^\d+$/.test(target) && +target >= 1 && +target <= count;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button type="button" size="sm" variant="outline" disabled={!page} onClick={() => onPage(page - 1)}>上一页</Button>
      <span className="tabular-nums">{page + 1} / {pages}</span>
      <Button type="button" size="sm" variant="outline" disabled={page + 1 >= pages} onClick={() => onPage(page + 1)}>下一页</Button>
      <Input className="w-24" aria-label="要定位的明细序号" placeholder="明细序号" inputMode="numeric"
        value={target} onChange={event => setTarget(event.target.value)} onKeyDown={event => {
          if (event.key !== "Enter") return;
          event.preventDefault();
          if (canJump) onJump(+target - 1);
        }} />
      <Button type="button" size="sm" variant="ghost" disabled={!canJump}
        onClick={() => onJump(+target - 1)}>定位</Button>
    </div>
  );
}

const fields = [
  ["sku", "品号 / SKU", 200, "md:col-span-3"],
  ["quantity", "数量（可空）", 10, "md:col-span-2"],
  ["unit", "单位", 40, "md:col-span-1"],
  ["source", "来源及行号", 500, "md:col-span-3"],
  ["sourceRow", "原行号", 500, "md:col-span-1"],
  ["version", "来源版本", 120, "md:col-span-2"],
] as const;

export function QuoteLineInputs({ row, index, change, children, preview = false }: {
  row: QuoteDraft; index: number; change: (row: QuoteDraft) => void; children?: ReactNode; preview?: boolean;
}) {
  const imported = row.imported;
  return (
    <div className="grid gap-1">
      {imported && <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-muted-foreground">明细 {index + 1} · 输入第 {imported.line} 行</span>
        {preview ? <label className="flex min-w-0 items-center gap-1">
          <span className="shrink-0">原品号</span>
          <Input className="max-w-48 font-mono" aria-label={`预览第 ${index + 1} 行原品号`} data-original-sku=""
            value={imported.original} onChange={event => change({
              ...row, imported: { ...imported, original: event.target.value },
            })} />
        </label> : <span className="break-all font-mono">{imported.original}</span>}
        <span className="whitespace-pre-wrap break-all font-mono">→ {row.sku || "（待映射）"}</span>
        {preview && row.sourceRow !== undefined && <span className="break-all text-muted-foreground">{sourceLabel(row)}</span>}
        {preview && children}
      </div>}
      <div className="grid grid-cols-2 items-end gap-2 md:grid-cols-12">
        {fields.map(([name, label, max, span]) => {
          if (row[name] === undefined) return null;
          const title = name === "sku" && row.imported ? "规范 SKU"
            : name === "source" && row.sourceRow !== undefined ? "来源" : label;
          return (
            <label key={name} className={`grid min-w-0 gap-1 ${!preview && name === "source" && row.sourceRow !== undefined ? "md:col-span-2" : span}`}>
              <span className="text-xs text-muted-foreground">{title}</span>
              <Input name={preview ? undefined : name} required={!preview && name !== "quantity"} maxLength={name === "quantity" ? undefined : max}
                aria-label={`${preview ? "预览" : ""}第 ${index + 1} 行${title}`}
                inputMode={name === "quantity" ? "numeric" : "text"} value={row[name]}
                onChange={event => change({ ...row, [name]: event.target.value })} />
            </label>
          );
        })}
        {!preview && children}
      </div>
    </div>
  );
}

export function QuoteImportPreview({ initial, issueId, customer, existing, checking, onBack, onConfirm }: {
  initial: QuoteDraft[]; issueId: string; customer: string; existing: QuoteDraft[]; checking: boolean;
  onBack: () => void; onConfirm: (rows: QuoteDraft[]) => void;
}) {
  const draft = useQuotePage(() => initial.map(previewEntry));
  const { rows: entries, dirty, page, start } = draft;
  const section = useRef<HTMLDivElement>(null);
  const prefix = useMemo(() => draftPrefixBytes(existing), [existing]);
  const linesBytes = useMemo(() => previewLinesBytes(prefix, entries), [prefix, entries]);
  const bytes = previewQuoteBytes(issueId, customer, linesBytes);
  const sizeError = quoteSizeError(bytes);
  const { errors, warnings, invalid, empty, duplicateRows, ambiguousRows, batchCounts, warningCount } = useMemo(() => {
    const conflicts = checkConflicts(entries.map(item => item.row), existing);
    const errors = entries.map((item, i) => [item.error, conflicts.errors[i]].filter(Boolean).join("，"));
    return {
      ...conflicts,
      errors,
      warningCount: conflicts.warnings.filter(Boolean).length,
      invalid: errors.filter(Boolean).length,
      empty: entries.filter(({ row }) => !row.quantity.trim()).length,
    };
  }, [entries, existing]);
  function applySku(group: string, sku: string) {
    if (dirty || !group || !canApplySku(sku)) return;
    draft.replace(entries.map(item => skuGroup(item.row) === group ? previewEntry({ ...item.row, sku }) : item));
  }
  function showLine(index: number) {
    draft.visit(Math.floor(index / linePageSize));
    const target = errors[index]?.includes("原品号") ? "[data-original-sku]" : errors[index] ? '[role="alert"]' : "input";
    requestAnimationFrame(() => section.current?.querySelector<HTMLElement>(
      `[data-preview-line="${index}"] ${target}`,
    )?.focus());
  }
  const recheck = <Button type="button" onClick={() => {
    draft.visit(page);
    requestAnimationFrame(() => section.current?.querySelector<HTMLElement>('[role="status"]')?.focus());
  }}>重新预检</Button>;

  return (
    <div className="grid min-w-0 gap-3" ref={section}>
      {dirty ? <div className="flex flex-wrap items-center justify-between gap-2">
        <p role="status">本页有修改，请重新预检后确认追加。翻页时会自动重新预检。</p>
        {recheck}
      </div> : <div className="flex flex-wrap items-center justify-between gap-2">
        <p role="status" tabIndex={-1} className="tabular-nums">
          共 {entries.length} 行 · 通过 {entries.length - invalid} · 待修正 {invalid} · 数量待确认 {empty}
          {!!duplicateRows && <span className="text-destructive"> · 来源重复 {duplicateRows}</span>}
          {!!ambiguousRows && <span className="text-destructive"> · 映射歧义 {ambiguousRows}</span>}
        </p>
        {!!invalid && <Button type="button" size="sm" variant="outline" onClick={() => showLine(errors.findIndex(Boolean))}>定位首个问题</Button>}
        {!!warningCount && <Button type="button" size="sm" variant="outline" onClick={() => showLine(warnings.findIndex(Boolean))}>
          核对跨来源或版本的映射差异（{warningCount} 行）
        </Button>}
      </div>}
      <p className="text-muted-foreground">
        请核对原品号 → 规范 SKU。建单会保留原品号、规范 SKU、数量、单位、来源及行号和版本，本单读者可见。
        同一来源和版本的原品号须统一映射。来源已含行号时按整格分组，跨组差异仅提示。
        {!dirty && <>含已有草稿预计提交 {bytes.toLocaleString("zh-CN")} 字节，上限 10 MiB。</>}
      </p>
      {!dirty && sizeError && <p role="alert" className="text-destructive">{sizeError}</p>}
      <QuoteLinePager count={entries.length} page={page} onPage={draft.visit} onJump={showLine} />
      {draft.visible.map(({ row, error }, offset) => {
        const index = start + offset;
        const group = skuGroup(row);
        const count = batchCounts.get(group) ?? 0;
        const message = dirty ? error : errors[index];
        const original = row.imported?.original.trim() ?? "";
        return (
          <div className="grid gap-1 border-b pb-3" key={index} data-preview-line={index}>
            <QuoteLineInputs preview row={row} index={index} change={next => draft.edit(index, previewEntry(next))}>
              {!canApplySku(row.sku) && canApplySku(original) && <Button type="button" size="xs" variant="outline"
                onClick={() => draft.edit(index, previewEntry({ ...row, sku: original }))}>用原品号填写 SKU</Button>}
              {row !== initial[index] && <Button type="button" size="xs" variant="outline"
                onClick={() => draft.edit(index, previewEntry(initial[index]))}>还原本行</Button>}
              {!dirty && count > 1 && <Button type="button" size="xs" variant="outline" disabled={!canApplySku(row.sku)}
                onClick={() => applySku(group, row.sku)}>本组同品号 {count} 行使用此 SKU</Button>}
            </QuoteLineInputs>
            {message && <p role="alert" tabIndex={-1} className="text-destructive">{message}</p>}
            {!dirty && warnings[index] && <p className="text-muted-foreground">{warnings[index]}</p>}
          </div>
        );
      })}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button type="button" variant="ghost" onClick={onBack}>返回列设置并放弃预览修改</Button>
        {dirty ? recheck : <Button type="button" disabled={checking || !!invalid || !!sizeError || !entries.length}
          onClick={() => onConfirm(entries.map(item => item.row))}>
          确认追加 {entries.length} 行到明细
        </Button>}
      </div>
    </div>
  );
}
