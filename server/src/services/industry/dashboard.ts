import { asc, eq, sql } from "drizzle-orm";
import { industryBatches as batches } from "@paperclipai/db";
import {
  industryReportSnapshotSchema, type IndustryBatch, type IndustryBatchSummary, type IndustryBoard,
  type IndustryDetail, type IndustryLine, type IndustryReportSnapshot, type IndustryTotal,
} from "@paperclipai/shared";
import { conflict } from "../../errors.js";
import { invisible, type CoordinationContext } from "../coordination/context.js";
import { batchContext, batchScope, candidates, isInvisible, lockedQuote, sourceLines } from "./access.js";
import { readBatchLines } from "./batch.js";
import type { BatchContext, IndustryContext } from "./context.js";
import { readReconciliation } from "./reconciliation.js";
import { readReport } from "./report.js";

export async function snapshot(ctx: BatchContext) {
  // The SQL function checks live authority and aggregates inside the DB.
  // A review-only reader never fetches individual purchases or their evidence.
  const [row] = await ctx.tx.execute<{ summary: unknown }>(sql`
    select industry.summary(${ctx.companyId}::uuid, ${ctx.batch.id}::uuid) as summary
  `);
  if (row?.summary == null) throw invisible();
  return industryReportSnapshotSchema.parse(row.summary);
}

async function totalsAndReport(ctx: BatchContext) {
  const { batch, roles } = ctx;
  const counts = await snapshot(ctx);
  const report = ctx.role === "owner" || roles.includes("follow") || roles.includes("review")
    ? await readReport(ctx, counts) : null;
  return {
    ...counts, report, roles, id: batch.id, quoteId: ctx.quoteId, issueId: ctx.issueId,
    version: batch.version, createdAt: batch.createdAt.toISOString(), timeZone: batch.schedule.timeZone,
  };
}

async function summary(ctx: BatchContext): Promise<IndustryBatchSummary> {
  const { report, ...common } = await totalsAndReport(ctx);
  if (!report) return { ...common, report: null };
  const { periods: _periods, ...metrics } = report;
  return { ...common, report: metrics };
}

function inconsistent(): never {
  throw conflict("跟办明细与核对汇总不一致，请刷新核对批次版本");
}

const measures = ["received", "qualified", "rejected", "pending", "outstanding"] as const;

// Reconcile the independently scoped projections before returning a detail.
// Do not present missing receipts or a partially visible ledger as zero.
export function checkTotals(
  lines: Pick<IndustryLine, "status" | "unit" | "quantity" | "reconciliation">[], snapshot: IndustryReportSnapshot,
) {
  const counts = { registered: 0, failed: 0, unknown: 0 };
  const totals = new Map<string, IndustryTotal>();
  for (const { status, unit, quantity, reconciliation } of lines) {
    counts[status]++;
    if (status !== "registered") {
      if (reconciliation) inconsistent();
      continue;
    }
    if (!reconciliation || reconciliation.received + reconciliation.outstanding !== quantity ||
        reconciliation.qualified + reconciliation.rejected + reconciliation.pending !== reconciliation.received) inconsistent();
    const total = totals.get(unit) ?? {
      unit, ordered: 0, received: 0, qualified: 0, rejected: 0, pending: 0, outstanding: 0,
    };
    total.ordered += quantity;
    for (const key of measures) total[key] += reconciliation[key];
    totals.set(unit, total);
  }
  if (snapshot.registered !== counts.registered || snapshot.failed !== counts.failed ||
      snapshot.unknown !== counts.unknown || !lines.length) inconsistent();
  for (const item of snapshot.totals) {
    const total = totals.get(item.unit);
    if (!total || total.ordered !== item.ordered || measures.some((key) => total[key] !== item[key])) inconsistent();
    totals.delete(item.unit);
  }
  if (totals.size) inconsistent();
}

async function batchDetail(ctx: BatchContext): Promise<IndustryBatch> {
  const common = await totalsAndReport(ctx);
  const lines: IndustryLine[] = [];
  if (ctx.role === "owner" || ctx.roles.some((role) => role !== "review")) {
    const purchases = await readBatchLines(ctx);
    const reconciliation = await readReconciliation(ctx);
    for (const line of purchases) {
      lines.push({ ...line, reconciliation: reconciliation.get(line.lineId) ?? null });
    }
    checkTotals(lines, common);
  }
  return {
    ...common, lines, schedule: ctx.batch.schedule, quoteVersion: ctx.batch.quoteVersion,
    assignments: [
      ...ctx.assignments.map(({ role, userId, expiresAt }) => ({ role, userId, expiresAt })),
      ...(ctx.inactiveAssignments ?? []),
    ],
  };
}

async function visibleBatches(ctx: IndustryContext, eligible?: Awaited<ReturnType<typeof candidates>>) {
  const rows = await ctx.tx.select().from(batches).where(batchScope(ctx)).orderBy(asc(batches.id)).for("share");
  const visible: BatchContext[] = [];
  for (const row of rows) {
    try {
      visible.push(await batchContext(ctx, row, eligible));
    } catch (error) {
      if (!isInvisible(error)) throw error;
    }
  }
  return visible;
}

function viewer(ctx: CoordinationContext) {
  return {
    companyId: ctx.companyId, viewerRevision: ctx.viewerRevision,
    canManage: ctx.role === "owner", accessExpiresAt: ctx.accessExpiresAt,
  };
}

export async function board(ctx: CoordinationContext): Promise<IndustryBoard> {
  const result: IndustryBatchSummary[] = [];
  if (ctx.role !== "viewer") {
    // Candidate links are RLS-scoped, but a native project ACL may still deny
    // them. Take shared locks in Issue order before reading any summary.
    const links = await ctx.tx.selectDistinct({ issueId: batches.issueId, quoteId: batches.quoteId })
      .from(batches).where(eq(batches.companyId, ctx.companyId)).orderBy(asc(batches.issueId));
    for (const link of links) {
      const probe = ctx.fork();
      let quote: IndustryContext;
      try {
        quote = await lockedQuote(probe, link.quoteId, false);
      } catch (error) {
        if (isInvisible(error)) continue;
        throw error;
      }
      if (quote.issueId !== link.issueId) throw invisible();
      const visible = await visibleBatches(quote);
      if (!visible.length) continue;
      for (const batch of visible) result.push(await summary(batch));
      probe.accept();
    }
  }
  return { ...viewer(ctx), batches: result };
}

export async function detail(ctx: CoordinationContext, quoteId: string): Promise<IndustryDetail> {
  const quote = await lockedQuote(ctx, quoteId, false);
  const eligible = ctx.role === "owner" ? await candidates(quote) : undefined;
  const visible = await visibleBatches(quote, eligible);
  if (!visible.length && ctx.role !== "owner") throw invisible();
  const result: IndustryBatch[] = [];
  for (const batch of visible) result.push(await batchDetail(batch));
  return {
    ...viewer(ctx), quoteId, issueId: quote.issueId, quoteVersion: quote.quoteVersion, batches: result,
    // Only the owner opens new batches. Other readers get the signed fields
    // within their batches, never the full source sheet or company directory.
    lines: ctx.role === "owner" ? await sourceLines(quote) : [],
    candidates: eligible ? [...eligible].map(([userId, { name }]) => ({ userId, name })) : [],
  };
}
