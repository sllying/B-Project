import { and, asc, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import {
  activityLog, coordinationDeliveries as deliveries, industryArrivals as arrivals,
  industryInspections as inspections, industryLines as purchases, industryReports as reports,
  statusDecisions as transitions,
} from "@paperclipai/db";
import { ISSUE_STATUSES } from "@paperclipai/shared";
import { invisible, type CoordinationContext } from "../coordination/context.js";
import { volumeLimit } from "./files.js";
import type { QuoteScope, Sheet } from "./quotes.js";

const actions = ["issue.created", "issue.updated", "issue.checked_out", "issue.released"];
const maxEvents = 10_000;

function activities(ctx: CoordinationContext, issueId: string) {
  return and(eq(activityLog.companyId, ctx.companyId), eq(activityLog.entityType, "issue"),
    eq(activityLog.entityId, issueId), inArray(activityLog.action, actions));
}

function applied(ctx: CoordinationContext, issueId: string) {
  return and(eq(transitions.companyId, ctx.companyId), eq(transitions.issueId, issueId),
    eq(transitions.applicationState, "applied"), isNotNull(transitions.appliedAt),
    inArray(transitions.fromStatus, ISSUE_STATUSES), inArray(transitions.toStatus, ISSUE_STATUSES));
}

// Native events may advance independently of the issue row. Pin the latest
// allowed event on each stream in the catalog. The two snapshot passes also
// compare every exported event, including back-dated events.
export async function eventHeads(ctx: CoordinationContext, issueId: string) {
  const [activity] = await ctx.tx.select({ id: activityLog.id }).from(activityLog)
    .where(activities(ctx, issueId)).orderBy(desc(activityLog.createdAt), desc(activityLog.id)).limit(1);
  const [transition] = await ctx.tx.select({ id: transitions.id }).from(transitions)
    .where(applied(ctx, issueId)).orderBy(desc(transitions.decisionVersion)).limit(1);
  return [activity?.id ?? null, transition?.id ?? null];
}

export async function issueEvents(ctx: CoordinationContext, issueId: string) {
  const activity = await ctx.tx.select({
    id: activityLog.id, action: activityLog.action, createdAt: activityLog.createdAt,
  }).from(activityLog).where(activities(ctx, issueId))
    .orderBy(asc(activityLog.createdAt), asc(activityLog.id)).limit(maxEvents + 1);
  if (activity.length > maxEvents) throw volumeLimit();
  const status = await ctx.tx.select({
    id: transitions.id, decisionVersion: transitions.decisionVersion, from: transitions.fromStatus,
    to: transitions.toStatus, appliedAt: transitions.appliedAt,
  }).from(transitions).where(applied(ctx, issueId))
    .orderBy(asc(transitions.decisionVersion)).limit(maxEvents - activity.length + 1);
  if (activity.length + status.length > maxEvents) throw volumeLimit();
  return { activity, status };
}

// Never export a personal submission from an earlier scope, even after its
// card became a team card. Match P2 projectHistory and deliveries_access;
// the current card and the viewer's binding have already been checked.
export async function deliveryEvents(ctx: CoordinationContext, issueId: string, version: number) {
  const rows = await ctx.tx.select({
    id: deliveries.id, cardVersion: deliveries.cardVersion, createdAt: deliveries.createdAt,
    action: sql<string>`case when ${deliveries.decision} is null then 'submit'
      when ${deliveries.decision}->>'decision' in ('accept','return')
      then ${deliveries.decision}->>'decision' else 'invalid' end`,
  }).from(deliveries).where(and(eq(deliveries.companyId, ctx.companyId), eq(deliveries.issueId, issueId),
    sql`${deliveries.generations} - ${deliveries.actorUserId} <> '{}'::jsonb`,
    sql`(not (${deliveries.generations} ? ${ctx.userId}::text)
      or ${deliveries.generations}->>${ctx.userId}::text = ${ctx.generation})`,
  )).orderBy(asc(deliveries.cardVersion)).limit(maxEvents + 1);
  if (rows.length > maxEvents) throw volumeLimit();
  if (rows.some((row) => row.cardVersion > version || row.action === "invalid")) throw invisible();
  return rows;
}

// Owner authority is provided by P5.2's current RLS policies on all four
// relations. No event author, grant, document identity, evidence or snapshot
// crosses this boundary. Do not join arrivals to every inspection and double
// count their quantities.
export async function industryEvents(ctx: CoordinationContext, scope: QuoteScope, sheet: Sheet) {
  const { revisions, quote } = scope;
  if (!revisions.length) return null;
  const versions = new Map(revisions.map((batch) => [batch.id, batch.version]));
  const ids = [...versions.keys()];
  type Source = typeof purchases | typeof arrivals | typeof inspections | typeof reports;
  const where = (t: Source) => and(eq(t.companyId, ctx.companyId), eq(t.quoteId, quote.id), inArray(t.batchId, ids));
  const fields = (t: Source) => ({ batchId: t.batchId, batchVersion: t.batchVersion, createdAt: t.createdAt });
  let remaining = maxEvents;
  function checked<T extends { batchId: string; batchVersion: number }>(rows: T[]) {
    remaining -= rows.length;
    if (remaining < 0) throw volumeLimit();
    if (rows.some((row) => row.batchVersion > (versions.get(row.batchId) ?? 0))) throw invisible();
    return rows;
  }
  const lines = checked(await ctx.tx.select({
    ...fields(purchases), lineId: purchases.lineId, lineVersion: purchases.lineVersion,
    quantity: purchases.quantity, status: purchases.status,
  }).from(purchases).where(where(purchases))
    .orderBy(asc(purchases.batchId), asc(purchases.lineId)).limit(remaining + 1));
  const registered = new Map<string, { version: number; outstanding: number }>();
  const seen = new Set<string>();
  for (const line of lines) {
    const source = sheet.byId.get(line.lineId);
    if (!source || line.lineVersion !== source.version || !["accepted", "corrected"].includes(source.status)) {
      throw invisible();
    }
    seen.add(line.batchId);
    if (line.status === "registered") {
      registered.set(line.batchId + "/" + line.lineId, { version: line.batchVersion, outstanding: line.quantity });
    }
  }
  if (seen.size !== versions.size) throw invisible();
  const received = checked(await ctx.tx.select({
    ...fields(arrivals), id: arrivals.id, lineId: arrivals.lineId, quantity: arrivals.quantity,
  }).from(arrivals).where(where(arrivals))
    .orderBy(asc(arrivals.batchId), asc(arrivals.batchVersion), asc(arrivals.id)).limit(remaining + 1));
  const pending = new Map<string, { version: number; count: number }>();
  for (const row of received) {
    const key = row.batchId + "/" + row.lineId;
    const line = registered.get(key);
    if (!line || row.batchVersion <= line.version || row.quantity > line.outstanding) throw invisible();
    line.outstanding -= row.quantity;
    pending.set(key + "/" + row.id, { version: row.batchVersion, count: row.quantity });
  }
  const inspected = checked(await ctx.tx.select({
    ...fields(inspections), id: inspections.id, lineId: inspections.lineId, arrivalId: inspections.arrivalId,
    qualified: inspections.qualified, rejected: inspections.rejected,
  }).from(inspections).where(where(inspections))
    .orderBy(asc(inspections.batchId), asc(inspections.batchVersion), asc(inspections.id)).limit(remaining + 1));
  for (const row of inspected) {
    const arrival = pending.get([row.batchId, row.lineId, row.arrivalId].join("/"));
    if (!arrival || row.batchVersion <= arrival.version || row.qualified + row.rejected > arrival.count) throw invisible();
    arrival.count -= row.qualified + row.rejected;
  }
  const reportEvents = checked(await ctx.tx.select({
    ...fields(reports), id: reports.id, dueAt: reports.dueAt, status: reports.status,
  }).from(reports).where(where(reports))
    .orderBy(asc(reports.batchId), asc(reports.batchVersion)).limit(remaining + 1));
  return { batches: revisions, lines, received, inspected, reportEvents };
}
