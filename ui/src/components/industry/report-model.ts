import {
  industryEvidenceSchema,
  type IndustryBatch, type IndustryBatchAssignment, type IndustryBatchSummary, type IndustryBoard, type IndustryCommand,
  type IndustryPeriod, type IndustryReportEvent, type IndustryReportSummary, type QuoteEvidence,
} from "@paperclipai/shared";
import { substantive } from "@/components/coordination/assistance-rules";
import { industryEvidenceKey } from "./batch-evidence";

type ReportCommand = Extract<IndustryCommand, { action: "submitReport" | "reviewReport" }>;
type Basis = Pick<IndustryBatch, "id" | "quoteId" | "roles" | "version" | "assignments">;
export type IssueCode = NonNullable<IndustryReportEvent["correction"]>;
export type ReportDraft = {
  version: number;
  supplement: "" | "evidence" | IssueCode;
  evidence: QuoteEvidence;
  minutes: string;
  decision: "" | "accept" | "return";
  reason: "" | IssueCode;
};

export function newReportDraft(version: number): ReportDraft {
  return { version, supplement: "", evidence: { source: "", version: "" }, minutes: "", decision: "", reason: "" };
}

function active(item: IndustryBatchAssignment) {
  return !item.inactive && Date.parse(item.expiresAt) > Date.now();
}

export function reportAssigned(
  batch: Pick<IndustryBatch, "roles" | "assignments">, userId: string, role: "follow" | "review",
) {
  return batch.roles.includes(role) && batch.assignments.some(item =>
    item.role === role && item.userId === userId && active(item));
}

export function reportAction(batch: Basis, period: IndustryPeriod, userId: string) {
  if (period.canSubmit && reportAssigned(batch, userId, "follow") &&
      (period.status === "overdue" || period.status === "pending" || period.status === "returned")) return "submitReport";
  if (period.canReview && reportAssigned(batch, userId, "review") && period.status === "submitted" &&
      period.history.at(-1)?.status === "submitted" &&
      !period.history.some(event => event.status === "submitted" && event.actorUserId === userId)) return "reviewReport";
  return null;
}

// Only an owner sees the complete roster. An empty assignment list for an
// employee says nothing about the other people assigned to this batch.
export function reportGuidance(
  batch: Basis, period: IndustryPeriod, userId: string, canManage: boolean, candidates?: ReadonlySet<string>,
) {
  if (period.status === "accepted") return "本期已验收，无需重复提交。";
  if (reportAction(batch, period, userId)) return null;
  const submitted = period.status === "submitted";
  if (canManage) {
    const role = submitted ? "review" : "follow";
    const assignee = batch.assignments.find(item => item.role === role);
    const label = submitted ? "管理验收人" : "跟单人";
    if (!assignee) return `本期缺少${label}，请在“分工与权限”中指定。`;
    if (!active(assignee) || (candidates && !candidates.has(assignee.userId)) ||
        (assignee.userId === userId && !batch.roles.includes(role))) {
      return `本期${label}的原分工已失效，请在“分工与权限”中撤销或改派。`;
    }
    if (submitted && period.history.some(item => item.status === "submitted" && item.actorUserId === assignee.userId)) {
      return "当前验收人提交过本期回执，请在“分工与权限”中改派其他验收人。";
    }
  }
  if (!submitted) return "本期由获权跟单人提交。";
  if (reportAssigned(batch, userId, "review") &&
      period.history.some(item => item.status === "submitted" && item.actorUserId === userId)) {
    return "你提交过本期回执，无法自行验收。请由公司负责人改派其他验收人。";
  }
  return "本期已提交，等待主管核验，跟单人无需再交。";
}

export function reportCommand(
  batch: Basis, period: IndustryPeriod, userId: string, draft: ReportDraft,
): ReportCommand | string {
  if (draft.version !== batch.version) return "批次有更新，请先核对最新汇总。";
  const action = reportAction(batch, period, userId);
  if (!action) return "本期已处理或分工有变化，请刷新后查看。";
  const target = { quoteId: batch.quoteId, batchId: batch.id, dueAt: period.dueAt, expectedVersion: draft.version };
  if (action === "reviewReport") {
    const { decision, reason } = draft;
    if (!decision) return "请选择核验结果。";
    if (decision === "accept" && period.changed) return "提交后汇总有变化，请退回核对。";
    if (decision === "return" && !reason) return "请选择退回理由。";
    return { ...target, action, decision, reason: decision === "return" && reason ? reason : null };
  }

  const correction = draft.supplement && draft.supplement !== "evidence" ? draft.supplement : null;
  let evidence: QuoteEvidence | null = null;
  let minutes = 0;
  if (draft.supplement) {
    const parsed = industryEvidenceSchema.safeParse(draft.evidence);
    if (!parsed.success || !substantive(parsed.data.source) || !substantive(parsed.data.version)) {
      return "请填有效凭证来源编号和版本，各限 120 位，首位为字母或数字，可用英文字母、数字和 . - _ /。";
    }
    evidence = parsed.data;
    minutes = Number(draft.minutes);
    if (!/^\d+$/.test(draft.minutes) || minutes > 10080) return "补录用时须为 0 至 10080 的整数分钟。";
  }
  if (period.status === "returned" && !period.changed) {
    if (!evidence) return "退回后汇总尚未变化，请补充凭证。";
    // A reference and a correction must be checked independently across all
    // submissions. Recombining two previous values is not an amendment.
    const key = industryEvidenceKey(evidence);
    let reused = false;
    let amended = correction !== null;
    for (const event of period.history) {
      if (event.status !== "submitted") continue;
      if (event.correction === correction) amended = false;
      if (event.evidence && industryEvidenceKey(event.evidence) === key) reused = true;
      if (reused && !amended) return "请补充本期未提交过的依据或勘误类别并附凭据。";
    }
  }
  return { ...target, action, correction, evidence, minutes };
}

type Counts = Pick<IndustryReportSummary, "due" | "submitted" | "rate">;
const percent = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 1 });

// Older browsers may not recognize a zone from the server's newer IANA data.
// Only the display changes. Commands always use the exact server deadline.
export function reportZone(timeZone: string) {
  try {
    new Intl.DateTimeFormat("zh-CN", { timeZone });
    return timeZone;
  } catch {
    return "UTC";
  }
}

export function reportRate({ due, submitted, rate }: Counts) {
  if (!due) return "暂无到期样本";
  const ratio = rate == null ? "比例待核对" : percent.format(rate);
  return `${ratio}（${submitted}/${due} 期）`;
}

export type ReportTask = {
  batch: IndustryBatchSummary;
  notes: string[];
  section: "batch" | "reconcile" | "report";
  dueAt?: string;
};

export function reportTasks({ batches, canManage }: Pick<IndustryBoard, "batches" | "canManage">) {
  const follow: ReportTask[] = [], receive: ReportTask[] = [], inspect: ReportTask[] = [];
  const submit: ReportTask[] = [], overdue: ReportTask[] = [], review: ReportTask[] = [], risks: ReportTask[] = [];
  let due = 0, submitted = 0, awaitingReview = 0, late = 0, returned = 0;
  for (const batch of batches) {
    const { report, roles, failed, unknown } = batch;
    const outstanding: string[] = [], pending: string[] = [], rejected: string[] = [];
    for (const { unit, outstanding: dueIn, pending: unchecked, rejected: defects } of batch.totals) {
      if (dueIn) outstanding.push(`未到 ${dueIn} ${unit}`);
      if (unchecked) pending.push(`待检 ${unchecked} ${unit}`);
      if (defects) rejected.push(`不合格 ${defects} ${unit}`);
    }
    const gaps: string[] = [];
    if (unknown) gaps.push(`外部结果待核对 ${unknown} 行`);
    if (roles.includes("follow") && (gaps.length || outstanding.length || rejected.length)) {
      follow.push({ batch, section: unknown ? "batch" : "reconcile", notes: [...gaps, ...outstanding, ...rejected] });
    }
    if (roles.includes("receive") && outstanding.length) receive.push({ batch, section: "reconcile", notes: outstanding });
    if (roles.includes("inspect") && pending.length) inspect.push({ batch, section: "reconcile", notes: pending });
    if (!report) continue;
    if (roles.includes("follow")) {
      if (report.overdue) overdue.push({ batch, section: "report", notes: [`${report.overdue} 期超期未交`] });
      if (report.returned || report.nextSubmitAt) {
        submit.push({
          batch, section: "report", notes: report.returned ? [`退回待补 ${report.returned} 期`] : [],
          dueAt: report.nextSubmitAt ?? undefined,
        });
      }
    }
    if (roles.includes("review") && report.reviewable) {
      review.push({ batch, section: "report", notes: [`待我核验 ${report.reviewable} 期`] });
    }

    // Only the authorized management projection contributes to this denominator.
    // The numerator counts first submissions among elapsed periods, never events.
    if (!canManage) continue;
    due += report.due;
    submitted += report.submitted;
    awaitingReview += report.awaitingReview;
    late += report.overdue;
    returned += report.returned;
    const notes: string[] = [];
    if (report.overdue) notes.push(`超期未交 ${report.overdue} 期`);
    if (report.returned) notes.push(`退回待补 ${report.returned} 期`);
    if (report.awaitingReview) notes.push(`已交待验 ${report.awaitingReview} 期`);
    if (failed) notes.push(`登记失败 ${failed} 行`);
    if (notes.length || gaps.length || outstanding.length || pending.length || rejected.length) {
      risks.push({ batch, section: "report", notes: [...notes, ...gaps, ...outstanding, ...pending, ...rejected] });
    }
  }
  return {
    groups: { 超期未交: overdue, 待我核验: review, 应交与待补: submit, 跟单: follow, 收货: receive, 质检: inspect },
    management: canManage ? {
      risks, due, submitted, awaitingReview, overdue: late, returned, rate: due ? submitted / due : null,
    } : null,
  };
}
