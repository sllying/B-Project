import type { Quote, QuoteDecision, QuoteLineStatus, QuoteRequirement } from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { invisible } from "./quote-workflow.js";

const decisions: Record<QuoteDecision, string> = {
  accept: "直接采用",
  correct: "修正采用",
  return: "退回重找",
  request: "待补件",
};
const statuses: Record<QuoteLineStatus, string> = {
  pending: "待核价",
  priced: "已核价",
  accepted: decisions.accept,
  corrected: decisions.correct,
  returned: decisions.return,
  requested: decisions.request,
};
const requirements: Record<QuoteRequirement, string> = { model: "型号", quantity: "数量", document: "文件" };

// Follow the audit CSV convention, also covering leading invisible characters
// and full-width formula prefixes in imported Chinese text.
const formulaPrefix = /^[\s\p{Cc}\p{Cf}]*[=+\-@＝＋－＠\t\r\n]/u;

function csvCell(value: string | number | null | undefined): string {
  const text = String(value ?? "");
  const safe = formulaPrefix.test(text) ? "'" + text : text;
  return /[",;\t\r\n]/.test(safe) ? '"' + safe.replaceAll('"', '""') + '"' : safe;
}

/** Serialize the service's fresh, authorized projection. This internal sheet
 * has an explicit field list independent of access to the pricing view. */
export function buildQuoteCsv(quote: Quote, now: Date = new Date()): string {
  if (
    !quote.capabilities?.read || !quote.capabilities.export ||
    (quote.accessExpiresAt === null && quote.capabilities.grant !== true) ||
    (quote.accessExpiresAt !== null && !(Date.parse(quote.accessExpiresAt) > now.getTime()))
  ) {
    throw invisible();
  }
  if (!quote.lines.length || quote.lines.length !== quote.lineCount) {
    throw unprocessable("询价明细不完整，无法导出。");
  }

  const rows = new Array<string>(quote.lines.length + 1);
  rows[0] = [
    "询价单ID", "单据版本", "单据状态", "客户", "行号", "明细ID", "行版本", "需求来源", "来源版本",
    "SKU", "数量", "单位", "行状态", "首次决定", "当前决定", "原因", "修正内容", "待补项",
    "补件内容", "补件来源", "补件版本", "原品号",
  ].join(",");
  const ids = new Set<string>();
  for (const line of quote.lines) {
    const id = line.id.toLowerCase();
    if (
      !Number.isInteger(line.lineNo) || line.lineNo < 1 || line.lineNo > quote.lineCount ||
      rows[line.lineNo] !== undefined || ids.has(id)
    ) {
      throw unprocessable("询价行号缺失或重复，无法导出。");
    }
    ids.add(id);
    rows[line.lineNo] = [
      quote.id, quote.version, quote.status === "finalized" ? "已验收" : "处理中", quote.customer,
      line.lineNo, line.id, line.version, line.source.source, line.source.version, line.sku, line.quantity, line.unit,
      statuses[line.status], line.firstDecision && decisions[line.firstDecision], line.decision && decisions[line.decision],
      line.reason, line.correction, line.requirement && requirements[line.requirement],
      line.supplement?.value, line.supplement?.evidence.source, line.supplement?.evidence.version, line.source.originalSku,
    ].map(csvCell).join(",");
  }
  return "\uFEFF" + rows.join("\r\n") + "\r\n";
}
