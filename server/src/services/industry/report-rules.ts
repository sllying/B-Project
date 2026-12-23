import { isDeepStrictEqual } from "node:util";
import type {
  IndustryCommand, IndustryPeriod, IndustryReport, IndustryReportEvent, IndustryReportSnapshot,
  IndustryRole, IndustrySchedule,
} from "@paperclipai/shared";
import { conflict, unprocessable } from "../../errors.js";
import { invisible } from "../coordination/context.js";
import { requireSubstance, sameEvidence } from "../coordination/responsibility-rules.js";
import { comparableEvidence } from "./batch-rules.js";
import { reportDeadlines } from "./report-calendar.js";

export type ReportCommand = Extract<IndustryCommand, { action: "submitReport" | "reviewReport" }>;
type ReportViewer = { userId: string; roles: readonly IndustryRole[] };
type ReportHistory = Map<number, IndustryReportEvent[]>;

function comparable(snapshot: IndustryReportSnapshot) {
  // jsonb key order and the order of per-unit groups are not business changes.
  const totals = [...snapshot.totals].sort((a, b) => a.unit < b.unit ? -1 : a.unit > b.unit ? 1 : 0);
  return { ...snapshot, totals };
}

export function projectReport(
  viewer: ReportViewer, schedule: IndustrySchedule, createdAt: Date, now: Date,
  snapshot: IndustryReportSnapshot, history: ReportHistory,
): IndustryReport {
  const basis = comparable(snapshot);
  const periods = reportDeadlines(schedule, createdAt, now).map((deadline): IndustryPeriod => {
    const due = deadline.getTime();
    const events = history.get(due) ?? [];
    const last = events.at(-1);
    const submission = events.findLast((event) => event.status === "submitted");
    const status = last?.status ?? (due <= now.getTime() ? "overdue" : "pending");
    // A late submission transfers the risk to review. A return gives the
    // employee a fresh window. Neither case becomes an unsubmitted period.
    const since = Math.max(due, last ? Date.parse(last.createdAt) : due);
    const escalated = status !== "accepted" && now.getTime() >= since + schedule.escalateAfterHours * 3_600_000;
    const canSubmit = viewer.roles.includes("follow") &&
      (status === "pending" || status === "overdue" || status === "returned");
    const canReview = viewer.roles.includes("review") && status === "submitted" &&
      !events.some((event) => event.status === "submitted" && event.actorUserId === viewer.userId);
    return {
      dueAt: deadline.toISOString(), status, escalated, canSubmit, canReview, history: events,
      changed: !!submission && !isDeepStrictEqual(comparable(submission.snapshot), basis),
    };
  });

  // Early submissions already need a reviewer but join the response-rate
  // denominator (and numerator) only at their deadline. Count first reports
  // once, including any subsequently returned for correction.
  const elapsed = periods.filter((period) => Date.parse(period.dueAt) <= now.getTime());
  const due = elapsed.length;
  const submitted = elapsed.filter((period) => period.history.length > 0).length;
  const next = periods[elapsed.length];
  const count = (status: IndustryPeriod["status"]) => periods.filter((period) => period.status === status).length;
  return {
    periods, due, submitted, rate: due ? submitted / due : null,
    overdue: count("overdue"), returned: count("returned"), awaitingReview: count("submitted"),
    accepted: count("accepted"), reviewable: periods.filter((period) => period.canReview).length,
    nextDueAt: next?.dueAt ?? null, nextSubmitAt: next?.canSubmit ? next.dueAt : null,
  };
}

type Decision = Pick<IndustryReportEvent, "status" | "minutes" | "correction" | "reason" | "evidence">;

export function reportDecision(report: IndustryReport, command: ReportCommand): Decision {
  const period = report.periods.find((row) => Date.parse(row.dueAt) === Date.parse(command.dueAt));
  if (!period) throw unprocessable("请选择已开放的回执周期");
  if (command.action === "submitReport") {
    if (!period.canSubmit) throw conflict("本期已提交或已验收，请刷新核对");
    const { minutes, correction, evidence } = command;
    if (evidence) requireSubstance(evidence.source, evidence.version);
    if (period.status === "returned" && !period.changed) {
      // Reassignment or cycling through rejected references must not reset
      // the period's history. Compare aliases, but retain the supplied codes.
      const submitted = period.history.filter((event) => event.status === "submitted");
      const ref = evidence && comparableEvidence(evidence);
      const reused = ref && submitted.some((event) =>
        event.evidence && sameEvidence(ref, comparableEvidence(event.evidence)));
      const amended = correction && !submitted.some((event) => event.correction === correction);
      if (!ref || (reused && !amended)) throw conflict("请补充本期未提交过的依据或勘误类别并附凭据");
    }
    return { status: "submitted", minutes, correction, evidence, reason: null };
  }
  if (period.status !== "submitted") throw conflict("本期没有待核验的回执");
  if (!period.canReview) throw invisible();
  if (command.decision === "accept" && period.changed) {
    throw conflict("提交后的跟办记录已有变化，请退回核对后再验收");
  }
  return {
    status: command.decision === "accept" ? "accepted" : "returned",
    reason: command.reason, minutes: null, correction: null, evidence: null,
  };
}
