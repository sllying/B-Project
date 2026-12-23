import { and, eq } from "drizzle-orm";
import { industryReports as reports } from "@paperclipai/db";
import type { IndustryReport, IndustryReportEvent, IndustryReportSnapshot } from "@paperclipai/shared";
import { conflict, unprocessable } from "../../errors.js";
import { assertVersion, invisible } from "../coordination/context.js";
import type { BatchContext } from "./context.js";
import { projectReport, reportDecision, type ReportCommand } from "./report-rules.js";

export { assertReportSchedule } from "./report-calendar.js";

function assertScope(ctx: BatchContext) {
  const { batch, companyId, quoteId, issueId, role, roles } = ctx;
  if (batch.companyId !== companyId || batch.quoteId !== quoteId || batch.issueId !== issueId ||
      role === "viewer" || (role !== "owner" && !roles.includes("follow") && !roles.includes("review"))) {
    throw invisible();
  }
}

async function historyFor(ctx: BatchContext, due?: Date) {
  // Select only the report projection. Reviewers need neither purchase lines
  // nor the original quote, assignment generations or private audit fields.
  const events = await ctx.tx.select({
    dueAt: reports.dueAt, id: reports.id, batchVersion: reports.batchVersion,
    actorUserId: reports.actorUserId, createdAt: reports.createdAt, status: reports.status,
    minutes: reports.minutes, correction: reports.correction, reason: reports.reason,
    evidence: reports.evidence, snapshot: reports.snapshot,
  }).from(reports).where(and(
    eq(reports.companyId, ctx.companyId), eq(reports.quoteId, ctx.quoteId), eq(reports.batchId, ctx.batch.id),
    due && eq(reports.dueAt, due),
  )).orderBy(reports.batchVersion);
  const history = new Map<number, IndustryReportEvent[]>();
  for (const { dueAt, createdAt, ...event } of events) {
    const key = dueAt.getTime();
    const entries = history.get(key) ?? [];
    entries.push({ ...event, createdAt: createdAt.toISOString() });
    history.set(key, entries);
  }
  return history;
}

export async function readReport(ctx: BatchContext, snapshot: IndustryReportSnapshot): Promise<IndustryReport> {
  assertScope(ctx);
  const history = await historyFor(ctx);
  return projectReport(ctx, ctx.batch.schedule, ctx.batch.createdAt, await ctx.now(), snapshot, history);
}

// The common API rechecks session, membership, issue, quote and live bindings
// before replay. New commands run under the same batch lock as material changes.
// The supplied snapshot comes from industry.summary inside that transaction.
export async function reportCommand(
  ctx: BatchContext, command: ReportCommand, snapshot: IndustryReportSnapshot,
): Promise<void> {
  assertScope(ctx);
  const { batch, quoteId, companyId } = ctx;
  const required = command.action === "submitReport" ? "follow" : "review";
  if (!ctx.roles.includes(required) || command.quoteId !== quoteId || command.batchId !== batch.id) throw invisible();
  assertVersion(batch.version - 1, command.expectedVersion);
  const dueAt = new Date(command.dueAt);
  if (!Number.isFinite(dueAt.getTime())) throw unprocessable("请核对回执截止时间");
  const history = await historyFor(ctx, dueAt);
  const now = await ctx.now();
  const report = projectReport(ctx, batch.schedule, batch.createdAt, now, snapshot, history);
  const decision = reportDecision(report, command);
  const [recorded] = await ctx.tx.insert(reports).values({
    companyId, quoteId, batchId: batch.id, batchVersion: batch.version, dueAt,
    actorUserId: ctx.userId, actorGeneration: ctx.generation, createdAt: now, snapshot, ...decision,
  }).onConflictDoNothing().returning({ id: reports.id });
  if (!recorded) throw conflict("回执版本已变更，请刷新核对");
}
