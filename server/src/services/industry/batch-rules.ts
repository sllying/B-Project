import { createHash } from "node:crypto";
import type { industryLines } from "@paperclipai/db";
import {
  industryDocumentIdentity, type IndustryDocument, type IndustryPreflight, type IndustryQuoteLine,
  type IndustrySchedule, type IndustrySelection, type QuoteEvidence,
} from "@paperclipai/shared";
import { conflict, HttpError, unprocessable } from "../../errors.js";
import { assertVersion, invisible } from "../coordination/context.js";
import { planDigest } from "../coordination/plan-rules.js";
import {
  normalizeReference, requireNewEvidence, requireSubstance, sameEvidence,
} from "../coordination/responsibility-rules.js";
import type { IndustryContext } from "./context.js";

type Purchase = typeof industryLines.$inferSelect;
type Approval = Pick<IndustryContext,
  "companyId" | "issueId" | "quoteId" | "quoteVersion" | "viewerRevision" | "assignments" | "sourceLines"
>;
type Retry = { batchId: string; expectedVersion: number; prior: Purchase };
export type Allocation = { reserved: number; unknown: boolean; originalSku: string | null };
type Ledger = {
  allocations: ReadonlyMap<string, Allocation>;
  taken: ReadonlySet<string>;
  nonExecutions: readonly { lineId: string; effectKey: string; original: QuoteEvidence; evidence: QuoteEvidence | null }[];
};

export function purchaseKey(document: IndustryDocument) {
  return createHash("sha256").update(industryDocumentIdentity(document)).digest("hex");
}

function sameMapping(line: IndustrySelection, source: IndustryQuoteLine) {
  return !!line.originalSku && !!normalizeReference(line.originalSku) &&
    (source.originalSku === null || line.originalSku === source.originalSku) &&
    line.sku === source.sku && line.unit === source.unit;
}

function withinQuantity(quantity: number, available: number) {
  return Number.isSafeInteger(quantity) && quantity > 0 && quantity <= available;
}

// Consumers must also check their own allowed state (registered for receipt,
// unknown for reconciliation). A failed row may legitimately be over quantity.
export function assertPurchaseSource(line: Purchase, source: IndustryQuoteLine | undefined) {
  if (!source || line.lineId !== source.lineId || line.lineNo !== source.lineNo ||
      line.lineVersion !== source.lineVersion || !sameMapping(line, source) ||
      line.source.source !== source.source.source || line.source.version !== source.source.version ||
      line.acceptedQuantity !== source.quantity || !withinQuantity(line.quantity, source.quantity) ||
      line.effectKey !== purchaseKey(line.document)) {
    throw conflict("采购登记与签验明细或原始凭证不一致，请核对");
  }
}

function duplicates(values: string[]) {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) repeated.add(value);
    seen.add(value);
  }
  return repeated;
}

function sourceKey(line: IndustryQuoteLine) {
  return JSON.stringify([normalizeReference(line.source.source), normalizeReference(line.source.version)]);
}

// Match the numeric aliases recognized by industryDocumentIdentity without
// changing the evidence as recorded or displayed.
export function comparableEvidence(ref: QuoteEvidence): QuoteEvidence {
  const normalize = (part: string) => normalizeReference(part).replace(/^0+(?=\d+$)/, "");
  return { source: normalize(ref.source), version: normalize(ref.version) };
}

// Only the P1 importer's explicit row suffix identifies a sheet. Legacy
// locations are opaque. Do not merge unrelated files or source versions.
function ambiguousMappings(lines: IndustryQuoteLine[], selections: IndustrySelection[], allocations: Ledger["allocations"]) {
  const supplied = new Map(selections.map((line) => [line.lineId, line.originalSku]));
  const mappings = new Map<string, string>();
  const groups = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const line of lines) {
    // A selected replacement must not hide an earlier mapping from a sibling.
    // Keep source revisions opaque: "01" and "1" can be different P1 imports.
    const original = line.originalSku ?? allocations.get(line.lineId)?.originalSku ?? supplied.get(line.lineId);
    const suffix = line.source.source.lastIndexOf(" · 第 ");
    if (!original || suffix <= 0 || !line.source.source.endsWith(" 行")) continue;
    const key = JSON.stringify([
      normalizeReference(line.source.source.slice(0, suffix)), line.source.version,
      normalizeReference(original),
    ]);
    if (supplied.has(line.lineId)) groups.set(line.lineId, key);
    if (!mappings.has(key)) mappings.set(key, line.sku);
    else if (mappings.get(key) !== line.sku) conflicts.add(key);
  }
  return (lineId: string) => conflicts.has(groups.get(lineId) ?? "");
}

// A rejected proof follows both the signed line and the external document
// position, even after a different owner opens a new batch. Other positions
// on the same document can still have independent outcomes.
function rejectedProofs(rows: Ledger["nonExecutions"]) {
  const keys = new Set<string>();
  const key = (target: string, ref: QuoteEvidence) => JSON.stringify([target, comparableEvidence(ref)]);
  for (const { lineId, effectKey, original, evidence } of rows) {
    if (!evidence) throw invisible();
    for (const ref of [original, evidence]) {
      keys.add(key(lineId, ref));
      keys.add(key(effectKey, ref));
    }
  }
  return (lineId: string, effectKey: string, ref: QuoteEvidence) =>
    keys.has(key(lineId, ref)) || keys.has(key(effectKey, ref));
}

function documentProblem(document: IndustryDocument, source: IndustryQuoteLine, rejected: boolean) {
  const { evidence } = document;
  try {
    requireSubstance(document.system, document.number, document.position, evidence.source, evidence.version);
  } catch (error) {
    if (error instanceof HttpError && error.status === 422) return "请填写已有外部凭证的真实编号、行位和来源版本";
    throw error;
  }
  if (sameEvidence(comparableEvidence(evidence), comparableEvidence(source.source))) return "请提供独立于询价原件的采购凭证";
  if (rejected) return "已核实未执行，请提供新的采购凭证依据";
  return null;
}

export function assertRetryable(prior: Purchase) {
  if (prior.status === "unknown") throw conflict("外部结果仍待核实，不能补跑");
  if (prior.status !== "failed") throw conflict("已登记的采购行不能补跑");
}

// Compare against the whole signed sheet, including unselected rows. An
// ambiguous source location cannot be disambiguated by deselecting a sibling.
export function reviewPurchases(
  ctx: Approval, schedule: IndustrySchedule, selections: IndustrySelection[],
  { allocations, taken, nonExecutions }: Ledger, retry?: Retry,
) {
  if (retry) {
    if (selections.length !== 1 || selections[0].lineId !== retry.prior.lineId) throw invisible();
    assertRetryable(retry.prior);
  }
  const sources = new Map(ctx.sourceLines.map((source) => [source.lineId, source]));
  const ambiguous = duplicates(ctx.sourceLines.map(sourceKey));
  const hasAmbiguousMapping = ambiguousMappings(ctx.sourceLines, selections, allocations);
  const rejected = rejectedProofs(nonExecutions);
  const keys = selections.map((line) => purchaseKey(line.document));
  const repeated = duplicates(keys);
  if (duplicates(selections.map((line) => line.lineId)).size) throw unprocessable("不能重复选择同一询价行");

  const rows = selections.map((selection, index) => {
    const source = sources.get(selection.lineId);
    if (!source) throw invisible();
    const effectKey = keys[index];
    const allocation = allocations.get(selection.lineId) ?? { reserved: 0, unknown: false, originalSku: null };
    let reason: string | null = null;
    if (selection.lineVersion !== source.lineVersion) reason = "签验明细版本已变化，请刷新";
    else if (!normalizeReference(source.source.source) || !normalizeReference(source.source.version) ||
      ambiguous.has(sourceKey(source))) reason = "原件行位与版本缺失或重复，无法唯一定位来源";
    else if (hasAmbiguousMapping(source.lineId)) reason = "同一原件及版本中，原品号对应多个规范 SKU";
    else if (!selection.originalSku) reason = "请根据原件补录缺失的原品号";
    else if (!sameMapping(selection, source) ||
      (allocation.originalSku !== null && allocation.originalSku !== selection.originalSku)) {
      reason = "原品号、规范 SKU 或单位与签验行或先前登记不一致";
    } else if (allocation.unknown) reason = "该询价行有待核实的采购结果，请先核对";
    else if (!withinQuantity(selection.quantity, source.quantity - allocation.reserved)) reason = "采购量超出签验行的可登记余量";
    else if (repeated.has(effectKey)) reason = "本次选择中外部单号与行位重复";
    else if (taken.has(effectKey)) reason = "该凭证行不可用于本次登记，请核对单号和行位";
    else reason = documentProblem(selection.document, source, rejected(source.lineId, effectKey, selection.document.evidence));

    return { source, selection, effectKey, allocation, reason };
  });
  // JSONB can reorder object keys. Use the same deterministic encoding as
  // P2 approvals. Never sign a client-provided source, roster or row result.
  const digest = planDigest({
    domain: "industry.purchase.v1", companyId: ctx.companyId, issueId: ctx.issueId,
    quoteId: ctx.quoteId, quoteVersion: ctx.quoteVersion, viewerRevision: ctx.viewerRevision,
    assignments: ctx.assignments, schedule, rows,
    retry: retry && {
      batchId: retry.batchId, version: retry.expectedVersion,
      priorDigest: retry.prior.digest, priorVersion: retry.prior.batchVersion,
    },
  });
  const preflight: IndustryPreflight = {
    digest,
    lines: rows.map(({ source, reason }) => ({
      lineId: source.lineId, status: reason === null ? "ready" : "failed", reason,
    })),
  };
  return { rows, preflight };
}

export function assertConfirmed({ preflight, rows }: ReturnType<typeof reviewPurchases>, digest: string) {
  if (digest !== preflight.digest) throw new HttpError(412, "登记范围、分工或凭证状态已变化，请重新预检");
  for (const { source, selection } of rows) assertVersion(source.lineVersion, selection.lineVersion);
  if (!preflight.lines.some((line) => line.status === "ready")) {
    throw unprocessable("没有可登记的明细，请更正后重新预检");
  }
}

export function resolveUnknown(
  line: Purchase, outcome: "verified" | "not_executed", evidence: QuoteEvidence, previous: QuoteEvidence[],
) {
  if (line.status !== "unknown" || line.outcome !== "unknown") throw conflict("仅可核实结果未知的采购行");
  requireNewEvidence(comparableEvidence(evidence), [line.source, line.document.evidence, ...previous].map(comparableEvidence));
  return outcome === "verified"
    ? { status: "registered" as const, evidence, reason: null }
    : { status: "failed" as const, evidence, reason: "已核实外部未执行，可更正后重新预检" };
}
