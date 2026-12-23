import { createQuoteSchema } from "@paperclipai/shared";
import { fallback, inputLine, type Mapping, type RecordRow } from "./quote-import-table";

export type QuoteDraft = {
  sku: string;
  quantity: string;
  unit: string;
  source: string;
  version: string;
  sourceRow?: string;
  imported?: { line: number; original: string };
};

export const blankLine: QuoteDraft = { sku: "", quantity: "", unit: "", source: "", version: "" };
export const linePageSize = 25;

export function visibleQuotePage<T>(rows: T[], start: number, pending: ReadonlyMap<number, T>) {
  return rows.slice(start, start + linePageSize).map((row, i) => pending.get(start + i) ?? row);
}

export function applyQuoteEdits<T>(rows: T[], pending: ReadonlyMap<number, T>) {
  if (!pending.size) return rows;
  const updated = rows.slice();
  pending.forEach((value, index) => { updated[index] = value; });
  return updated;
}

export function mapRecord(record: RecordRow, mapping: Mapping, common: { source: string; version: string }): QuoteDraft {
  if (mapping.quantity < 0 && mapping.quantity !== fallback) throw new Error("请先确认数量列。");
  const cell = (index: number) => record.cells[index]?.trim() ?? "";
  const original = cell(mapping.original);
  return {
    imported: { line: record.line, original },
    sku: mapping.sku === fallback ? original : cell(mapping.sku),
    quantity: cell(mapping.quantity),
    unit: cell(mapping.unit),
    source: mapping.source === fallback ? common.source : cell(mapping.source),
    sourceRow: mapping.row === fallback ? undefined : mapping.row === inputLine ? String(record.line) : cell(mapping.row),
    version: mapping.version === fallback ? common.version : cell(mapping.version),
  };
}

// Keep the P1 evidence shape and use exactly the same identity at both checks.
export function sourceLabel(row: QuoteDraft) {
  return row.sourceRow === undefined ? row.source.trim() : `${row.source.trim()} · 第 ${row.sourceRow.trim()} 行`;
}

function onlyBlankLine(existing: QuoteDraft[]) {
  return existing.length === 1 && Object.values(existing[0]).every(value => value === "");
}

export function appendImport(existing: QuoteDraft[], additions: QuoteDraft[]) {
  // Keep the source separate from its row number until the P1 payload is built.
  return onlyBlankLine(existing) ? additions : [...existing, ...additions];
}

const lineSchema = createQuoteSchema.shape.lines.element;
const labels = { sku: "品号 / SKU", unit: "单位", source: "来源及行号", version: "来源版本", originalSku: "原品号" };

function looksLikeFormula(value: string) {
  // Normalize only for detection. A leading sign alone is common in real SKUs.
  const plain = value.normalize("NFKC").replace(/[\s\p{Cc}\p{Cf}]/gu, "");
  if (plain.startsWith("=")) return true;
  if (!/^[+@-]/.test(plain)) return false;
  const expression = plain.replace(/^[+@-]+/, "");
  return /^(?:=|\(|[\p{L}_][\p{L}\d_.]*\(|(?:SUM|HYPERLINK|AVERAGE|COUNT)$|\d+(?:\.\d+)?[+*/^&-]\d)/iu.test(expression)
    || expression.includes("|") || expression.includes("!");
}

// Imported cells can exceed an input's maxLength. Don't replicate such a cell
// across a large batch before the POST size check can run.
export function canApplySku(value: string) {
  return lineSchema.shape.sku.safeParse(value).success && !looksLikeFormula(value);
}

function linePayload(row: QuoteDraft) {
  const quantity = row.quantity.trim();
  return {
    sku: row.sku.trim(),
    quantity: quantity === "" ? null : /^[1-9]\d{0,9}$/.test(quantity) ? Number(quantity) : NaN,
    unit: row.unit.trim(),
    source: {
      source: sourceLabel(row), version: row.version.trim(),
      ...(row.imported && { originalSku: row.imported.original.trim() }),
    },
  };
}

export function parseQuoteLine(row: QuoteDraft) {
  const parsed = lineSchema.safeParse(linePayload(row));
  const problems = new Set<string>();
  if (row.imported) {
    // Older shared builds may reject or strip the field. Never retry without it.
    const supported = parsed.success
      ? "originalSku" in parsed.data.source && parsed.data.source.originalSku === row.imported.original.trim()
      : !parsed.error.issues.some(issue => issue.code === "unrecognized_keys" && issue.keys.includes("originalSku"));
    if (!supported) return { line: null, error: "当前版本无法保存原品号，请更新后重试" };
    if (!row.source.trim()) problems.add("缺少来源");
    if (row.sourceRow !== undefined && !row.sourceRow.trim()) problems.add("缺少原行号");
    // Imported values are plain text. Don't carry spreadsheet formulas into evidence.
    const values = { 原品号: row.imported.original, 规范SKU: row.sku, 单位: row.unit, 来源: row.source, 原行号: row.sourceRow, 版本: row.version };
    for (const [label, value] of Object.entries(values)) {
      if (value && looksLikeFormula(value)) problems.add(`${label}疑似公式，请转为值`);
    }
  }
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const field = issue.path.at(-1);
      if (field === "quantity") problems.add("数量应为 1 至 2147483647 的正整数或留空，不能带前导零");
      else if (typeof field === "string" && Object.hasOwn(labels, field)) {
        const label = labels[field as keyof typeof labels];
        problems.add(issue.code === "too_big" ? `${label}最多 ${issue.maximum} 个字符` : `请核对${label}是否为空或含控制字符`);
      } else problems.add("明细格式无效");
    }
  }
  const error = [...problems].join("，");
  return { line: parsed.success && !error ? parsed.data : null, error };
}

// Mirrors server/src/http/body-limits.ts DEFAULT_JSON_BODY_LIMIT_BYTES.
// The raw file limit is independent of the size of the single quote POST.
const maxQuoteBytes = 10 * 1024 * 1024;
const utf8 = new TextEncoder();

export function quoteJsonBytes(value: unknown) {
  return utf8.encode(JSON.stringify(value)).byteLength;
}

export function quoteSizeError(bytes: number) {
  return bytes > maxQuoteBytes
    ? `整单提交内容超过 10 MiB 上限，多出 ${bytes - maxQuoteBytes} 字节。草稿已保留，请精简来源说明或明细后重试。`
    : "";
}

// Keep only a byte count alongside each editable preview row. A correction
// re-encodes that row once, never a growing prefix or the entire batch.
export function previewEntry(row: QuoteDraft) {
  const { line, error } = parseQuoteLine(row);
  return { row, error, bytes: quoteJsonBytes(line ?? linePayload(row)) };
}

export function draftPrefixBytes(existing: QuoteDraft[]) {
  // Every retained line is followed by a comma before the next line or batch.
  if (onlyBlankLine(existing)) return 0;
  return existing.reduce((bytes, row) => bytes + quoteJsonBytes(linePayload(row)) + 1, 0);
}

export function previewLinesBytes(prefix: number, entries: { bytes: number }[]) {
  const withTrailingComma = entries.reduce((sum, item) => sum + item.bytes + 1, prefix);
  return Math.max(0, withTrailingComma - 1);
}

export function previewQuoteBytes(issueId: string, customer: string, linesBytes: number) {
  return quoteJsonBytes({ issueId, customer: customer.trim(), lines: [] }) + linesBytes;
}

type Position = { at: string; sku: string; imported: boolean };

// A legacy combined location is opaque. Never guess which part is a row number.
export function skuGroup(row: QuoteDraft) {
  const original = row.imported?.original.trim();
  return original && row.source.trim() && row.version.trim()
    ? JSON.stringify([row.source.trim(), row.version.trim(), original]) : "";
}

// Compare all incoming lines and the existing draft in two linear passes.
// Manual-only rows keep their original P1 validation.
export function checkConflicts(rows: QuoteDraft[], existing: QuoteDraft[] = []) {
  const sources = new Map<string, Position>();
  const originals = new Map<string, Position>();
  const duplicates = new Map<string, string>();
  const ambiguous = new Map<string, string>();
  const acrossSources = new Map<string, Position>();
  const differing = new Map<string, string>();
  const batchCounts = new Map<string, number>();
  function index(row: QuoteDraft, at: string) {
    const source = row.source.trim() && row.version.trim() && (row.sourceRow === undefined || row.sourceRow.trim())
      ? JSON.stringify([sourceLabel(row), row.version.trim()]) : "";
    const original = row.imported?.original.trim() ?? "";
    const group = skuGroup(row);
    const sku = row.sku.trim();
    const position = { at, sku, imported: !!row.imported };
    if (source) {
      const prior = sources.get(source);
      if (!prior) sources.set(source, position);
      else if ((prior.imported || row.imported) && !duplicates.has(source)) duplicates.set(source, at);
    }
    if (group && sku) {
      const prior = originals.get(group);
      if (!prior) originals.set(group, position);
      else if (sku !== prior.sku && !ambiguous.has(group)) ambiguous.set(group, at);
      const first = acrossSources.get(original);
      if (!first) acrossSources.set(original, position);
      else if (first.sku !== sku && !differing.has(original)) differing.set(original, at);
    }
    return { at, source, original, group, sku };
  }
  existing.forEach((row, i) => index(row, `已有明细第 ${i + 1} 行`));
  const refs = rows.map((row, i) => {
    const ref = index(row, `明细 ${i + 1}`);
    if (ref.group) batchCounts.set(ref.group, (batchCounts.get(ref.group) ?? 0) + 1);
    return ref;
  });
  let duplicateRows = 0;
  let ambiguousRows = 0;
  const warnings: string[] = [];
  const errors = refs.map(({ at, source, original, group, sku }) => {
    const firstSource = sources.get(source);
    const firstCode = originals.get(group);
    const duplicate = firstSource && duplicates.has(source) && (firstSource.at === at ? duplicates.get(source) : firstSource.at);
    const conflict = firstCode && ambiguous.has(group) && (firstCode.sku === sku ? ambiguous.get(group) : firstCode.at);
    const first = acrossSources.get(original);
    const other = !conflict && group && sku && first && differing.has(original)
      && (first.sku === sku ? differing.get(original) : first.at);
    warnings.push(other ? `与${other}的来源或版本不同，同一原品号对应不同 SKU，请核对。` : "");
    if (duplicate) duplicateRows++;
    if (conflict) ambiguousRows++;
    return [
      duplicate && `与${duplicate}来源、行号及版本重复`,
      conflict && `与${conflict}的原品号相同，规范 SKU 有歧义`,
    ].filter(Boolean).join("，");
  });
  return { errors, warnings, batchCounts, duplicateRows, ambiguousRows };
}
