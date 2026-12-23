import {
  industryDocumentIdentity, industryDocumentSchema,
  type IndustryBatch, type IndustryDocument, type IndustryQuoteLine, type IndustrySelection,
} from "@paperclipai/shared";
import { readQuoteTable } from "@/lib/quote-import-table";
import { canApplySku } from "@/lib/quote-import";
import { industryEvidenceKey } from "./batch-evidence";

export const batchLimit = 500;
export type LineDraft = {
  lineVersion: number;
  originalSku: string;
  quantity: string;
  document: IndustryDocument;
  outcome: IndustrySelection["outcome"] | "";
};
export type Selection = ReadonlyMap<string, LineDraft>;

// Only an owner gets the complete set of batches needed to estimate availability.
// The server still checks current quantities and effect identities on every write.
export function sourceIndex(lines: IndustryQuoteLine[], batches: IndustryBatch[]) {
  const byId = new Map<string, IndustryQuoteLine>();
  const byNumber = new Map<number, IndustryQuoteLine>();
  const remaining = new Map<string, number>();
  const originals = new Map<string, string>();
  const held = new Set<string>();
  const used = new Set<string>();
  const nonExecution = new Map<string, Map<string, string>>();
  for (const line of lines) {
    byId.set(line.lineId, line);
    byNumber.set(line.lineNo, line);
    remaining.set(line.lineId, line.quantity);
  }
  for (const batch of batches) {
    for (const line of batch.lines) {
      // The same signed line or external document position can recur in another
      // batch. A failed preflight alone does not invalidate its evidence.
      for (const record of line.history) {
        if (record.status !== "failed" || !record.evidence) continue;
        const purchase = industryEvidenceKey(record.document.evidence);
        const verification = industryEvidenceKey(record.evidence);
        const at = `批次 ${batch.id.slice(0, 8)} 版本 ${record.batchVersion}`;
        for (const key of [record.lineId, industryDocumentIdentity(record.document)]) {
          const invalid = nonExecution.get(key) ?? new Map<string, string>();
          invalid.set(purchase, at);
          invalid.set(verification, at);
          nonExecution.set(key, invalid);
        }
      }
      if (line.status !== "registered" && line.status !== "unknown") continue;
      if (line.originalSku) originals.set(line.lineId, line.originalSku);
      if (line.status === "unknown") held.add(line.lineId);
      used.add(industryDocumentIdentity(line.document));
      remaining.set(line.lineId, (remaining.get(line.lineId) ?? 0) - line.quantity);
    }
  }
  return { byId, byNumber, remaining, originals, used, held, nonExecution };
}
export type SourceIndex = ReturnType<typeof sourceIndex>;

function parseDocument(value: IndustryDocument) {
  const check = industryDocumentSchema.safeParse(value);
  if (check.success) return check.data;
  const names: Record<string, string> = {
    system: "系统代号", number: "单号", position: "行位", source: "凭证来源编号", version: "凭证版本",
  };
  const errors = new Set(check.error.issues.map(issue => names[String(issue.path.at(-1))] ?? "凭证"));
  return `请核对${[...errors].join("、")}`;
}

export function inspectSelection(drafts: Selection, index: SourceIndex) {
  const lines: IndustrySelection[] = [];
  const errors = new Map<string, string>();
  const warnings = new Map<string, string>();
  const seen = new Map<string, string>();
  const duplicates = new Set<string>();
  let unknown = 0;
  for (const [lineId, draft] of drafts) {
    const source = index.byId.get(lineId);
    if (!source || draft.lineVersion !== source.lineVersion) {
      errors.set(lineId, "询价行已变更，请取消选择后按新版本重新核对");
      continue;
    }
    const quantity = Number(draft.quantity);
    const originalSku = source.originalSku ?? (draft.originalSku.trim() || null);
    if (originalSku === null) warnings.set(lineId, "请根据原件补录原品号");
    else if (!source.originalSku && !canApplySku(originalSku)) errors.set(lineId, "请核对原品号，限 200 字且不含公式");
    else if (index.originals.has(lineId) && originalSku !== index.originals.get(lineId)) {
      warnings.set(lineId, "原品号与此前登记不一致");
    }
    const document = parseDocument(draft.document);
    if (!/^[1-9]\d*$/.test(draft.quantity) || !Number.isSafeInteger(quantity) || quantity > 2147483647) {
      errors.set(lineId, "请填写有效的正整数数量");
    } else if (index.held.has(lineId)) {
      warnings.set(lineId, "此行尚有未知结果，需先核实");
    } else if (quantity > (index.remaining.get(lineId) ?? 0)) {
      warnings.set(lineId, "超过当前可登记余量");
    }
    if (typeof document === "string") {
      errors.set(lineId, document);
      continue;
    }
    const identity = industryDocumentIdentity(document);
    const evidence = industryEvidenceKey(document.evidence);
    const deniedAt = index.nonExecution.get(lineId)?.get(evidence) ?? index.nonExecution.get(identity)?.get(evidence);
    if (deniedAt) warnings.set(lineId, `${deniedAt} 已核实未执行。请提供新凭证，原采购凭证和核实补证均不可复用。`);
    const earlier = seen.get(identity);
    if (earlier) {
      duplicates.add(earlier);
      duplicates.add(lineId);
      warnings.set(earlier, "本批外部单号与行位重复");
      warnings.set(lineId, "本批外部单号与行位重复");
    } else if (index.used.has(identity)) {
      duplicates.add(lineId);
      warnings.set(lineId, "该外部单行已登记或挂起");
    }
    seen.set(identity, lineId);
    if (!draft.outcome) errors.set(lineId, "请选择外部核实结果");
    else if (!errors.has(lineId)) {
      if (draft.outcome === "unknown") unknown++;
      const { lineVersion, sku, unit } = source;
      lines.push({ lineId, lineVersion, originalSku, sku, quantity, unit, document, outcome: draft.outcome });
    }
  }
  return { lines, errors, warnings, unknown, duplicates: duplicates.size };
}

// Match by quote line number, never by paste order, SKU or a client-supplied ID.
export function pasteSelections(text: string, drafts: Selection, index: SourceIndex) {
  const { records } = readQuoteTable(text, "auto");
  if (records.length + drafts.size > batchLimit) throw new Error(`单批最多 ${batchLimit} 行，请拆分后再填入。`);
  const next = new Map(drafts);
  for (const { line, cells } of records) {
    const at = `粘贴第 ${line} 行`;
    if (cells.length !== 8 && cells.length !== 9) throw new Error(`${at} 应有 8 或 9 列，请检查空行、漏列或多余列。`);
    const [no, quantity, system, number, position, source, version, result, original = ""] = cells.map(cell => cell.trim());
    const row = /^\d+$/.test(no) && index.byNumber.get(Number(no));
    if (!row) throw new Error(`${at} 找不到对应的已签询价行，请核对行号。`);
    if (next.has(row.lineId)) throw new Error(`${at} 的询价行重复或已经选中，未覆盖原填写。`);
    if (original && row.originalSku && original !== row.originalSku) throw new Error(`${at} 原品号与已签行不符。`);
    if (original && !row.originalSku && !canApplySku(original)) throw new Error(`${at} 请核对补录的原品号。`);
    const document = parseDocument({ system, number, position, evidence: { source, version } });
    if (typeof document === "string") throw new Error(`${at} ${document}。`);
    if (!/^[1-9]\d*$/.test(quantity) || Number(quantity) > 2147483647) throw new Error(`${at} 数量须为正整数。`);
    if (result !== "已发生" && result !== "未知") throw new Error(`${at} 请明确填写“已发生”或“未知”。`);
    next.set(row.lineId, {
      lineVersion: row.lineVersion, originalSku: row.originalSku ?? original,
      quantity, document, outcome: result === "已发生" ? "verified" : "unknown",
    });
  }
  return next;
}
