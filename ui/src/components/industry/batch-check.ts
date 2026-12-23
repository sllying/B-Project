import {
  industryEvidenceSchema, industryRoleSchema,
  type IndustryBatch, type IndustryCommand, type IndustryDetail, type IndustryLine,
  type IndustryPreflight, type IndustrySelection, type QuoteEvidence,
} from "@paperclipai/shared";
import { substantive } from "@/components/coordination/assistance-rules";
import { industryEvidenceKey } from "./batch-evidence";
import { reportAssigned } from "./report-model";

export type Precheck = Extract<IndustryCommand, { action: "preflight" | "preflightRetry" }>;
export type Reconcile = Extract<IndustryCommand, { action: "reconcile" }>;

export function retryInput(detail: IndustryDetail, batch: IndustryBatch, failed: IndustryLine, line: IndustrySelection): Precheck | string {
  if (!detail.canManage || batch.quoteId !== detail.quoteId || !batch.lines.includes(failed) || failed.status !== "failed" ||
      failed.lineId !== line.lineId || failed.lineVersion !== line.lineVersion) {
    return "该行已变化或不可补跑，请重新核对。";
  }
  return {
    action: "preflightRetry", quoteId: detail.quoteId, batchId: batch.id, expectedVersion: batch.version, line,
  };
}

export function checkScope(detail: IndustryDetail, batch: IndustryBatch | null, input: Precheck, now: number) {
  if (!detail.canManage || detail.quoteId !== input.quoteId) return "当前无法管理该询价，请刷新。";
  if (detail.accessExpiresAt && !(Date.parse(detail.accessExpiresAt) > now)) return "当前授权已到期，请刷新。";
  const members = new Set(detail.candidates.map(item => item.userId));
  if (input.action === "preflightRetry") {
    if (batch?.id !== input.batchId || batch.version !== input.expectedVersion ||
        !batch.lines.some(row => row.lineId === input.line.lineId && row.status === "failed")) {
      return "批次或明细状态已变化，请重新核对后预检。";
    }
    if (industryRoleSchema.options.some(role => !batch.assignments.some(item =>
      item.role === role && !item.inactive && members.has(item.userId) && Date.parse(item.expiresAt) > now))) {
      return "分工缺失、失效或已到期，请先在“分工与权限”补齐当前有权成员。";
    }
  } else {
    if (batch || detail.quoteVersion !== input.quoteVersion) return "询价版本已变化，请核对后重新预检。";
    if (input.assignments.some(item => !members.has(item.userId) || !(Date.parse(item.expiresAt) > now))) {
      return "请为每项职责选择当前有权成员并填写将来的到期时间。";
    }
    if (!(Date.parse(input.schedule.endsAt) > now)) return "请设置将来的回执结束时间。";
    if (Date.parse(input.schedule.endsAt) - now > 366 * 86400000) return "回执周期最长 366 天。";
  }
  return null;
}

export function reviewSelection(input: Precheck, result: IndustryPreflight) {
  const requested = input.action === "preflight" ? input.lines : [input.line];
  const results = new Map(result.lines.map(row => [row.lineId, row]));
  const rows = [];
  let registered = 0;
  let unknown = 0;
  let failed = 0;
  for (const line of requested) {
    const verdict = results.get(line.lineId);
    if (!verdict) return null;
    results.delete(line.lineId);
    if (verdict.status === "failed") failed++;
    else if (line.outcome === "unknown") unknown++;
    else registered++;
    rows.push({ line, verdict });
  }
  if (results.size || result.lines.length !== rows.length) return null;
  // Confirm the exact checked input, including failures recorded for later correction.
  const command: Extract<IndustryCommand, { action: "confirm" | "retry" }> | null =
    failed === rows.length ? null : input.action === "preflight"
    ? { ...input, action: "confirm", digest: result.digest }
    : { ...input, action: "retry", digest: result.digest };
  return { rows, registered, unknown, failed, command, input, digest: result.digest };
}

export function reconcileInput(
  batch: IndustryBatch, userId: string, line: IndustryLine, version: number, outcome: Reconcile["outcome"] | "", evidence: QuoteEvidence,
): Reconcile | string {
  if (batch.version !== version) return "批次已更新，请核对最新记录。";
  if (line.status !== "unknown" || !batch.lines.includes(line) || !reportAssigned(batch, userId, "follow")) {
    return "仅本批跟单人可核实挂起行。";
  }
  if (!outcome) return "请选择核实结论。";
  const proof = industryEvidenceSchema.safeParse(evidence);
  if (!proof.success || !substantive(proof.data.source) || !substantive(proof.data.version)) {
    return "请核对核实凭证的来源编号与版本。";
  }
  const key = industryEvidenceKey(proof.data);
  const reused = (ref: QuoteEvidence) => industryEvidenceKey(ref) === key;
  if (reused(line.source) || reused(line.document.evidence) ||
      line.history.some(item => reused(item.document.evidence) || (item.evidence && reused(item.evidence)))) {
    return "请提供不同于原件和历次登记的独立核实凭证。";
  }
  return {
    action: "reconcile", quoteId: batch.quoteId, batchId: batch.id, expectedVersion: version,
    lineId: line.lineId, outcome, evidence: proof.data,
  };
}
