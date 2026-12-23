import type {
  IndustryCommand, IndustryDocument, IndustryLineStatus, IndustryReportEvent, IndustryReportSnapshot,
  IndustryRole, IndustrySchedule, IndustrySelection, QuoteEvidence,
} from "@paperclipai/shared";
import { sql } from "drizzle-orm";
import {
  check, foreignKey, index, integer, jsonb, pgSchema, primaryKey, text, timestamp, unique, uniqueIndex, uuid,
} from "drizzle-orm/pg-core";
import { quotes, quoteLines, quoteLineHistory } from "./quotes.js";

// 0523 owns FORCE RLS, the current-role projection, write guards and append-only history.
export const industry = pgSchema("industry");
const time = (name: string) => timestamp(name, { withTimezone: true });
const company = () => uuid("company_id").notNull();
const identity = () => uuid("id").notNull().defaultRandom();
const created = () => time("created_at").notNull().defaultNow();
const updated = () => time("updated_at").notNull().defaultNow();
const revision = () => ({
  companyId: company(), quoteId: uuid("quote_id").notNull(), batchId: uuid("batch_id").notNull(),
  batchVersion: integer("batch_version").notNull(), actorUserId: text("actor_user_id").notNull(),
  actorGeneration: uuid("actor_generation").notNull(), createdAt: created(),
});

export const industryBatches = industry.table("batches", {
  companyId: company(), id: identity(), issueId: uuid("issue_id").notNull(), quoteId: uuid("quote_id").notNull(),
  quoteVersion: integer("quote_version").notNull(), version: integer("version").notNull().default(1),
  digest: text("digest").notNull(), schedule: jsonb("schedule").$type<IndustrySchedule>().notNull(),
  createdByUserId: text("created_by_user_id").notNull(), creatorGeneration: uuid("creator_generation").notNull(),
  createdAt: created(), updatedAt: updated(),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  unique("industry_batch_scope").on(t.companyId, t.quoteId, t.id),
  foreignKey({ name: "industry_batch_quote_fk", columns: [t.companyId, t.quoteId], foreignColumns: [quotes.companyId, quotes.id] }),
  foreignKey({ name: "industry_batch_issue_fk", columns: [t.companyId, t.issueId], foreignColumns: [quotes.companyId, quotes.issueId] }),
  check("industry_batch_check", sql`${t.version} > 0 and ${t.quoteVersion} > 0 and ${t.digest} ~ '^[0-9a-f]{64}$'`),
]).enableRLS();

const batchColumns = [industryBatches.companyId, industryBatches.quoteId, industryBatches.id] as const;
export const industryAssignments = industry.table("assignments", {
  ...revision(), role: text("role").$type<IndustryRole>().notNull(),
  userId: text("user_id"), membershipGeneration: uuid("membership_generation"), expiresAt: time("expires_at"),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.batchId, t.role, t.batchVersion] }),
  foreignKey({ name: "industry_assignment_batch_fk", columns: [t.companyId, t.quoteId, t.batchId], foreignColumns: [...batchColumns] }),
  index("industry_assignments_user").on(t.companyId, t.userId, t.batchId),
  check("industry_assignment_check", sql`
    ${t.role} in ('follow','receive','inspect','review') and
    ((${t.userId} is null and ${t.membershipGeneration} is null and ${t.expiresAt} is null) or
      (${t.userId} is not null and ${t.membershipGeneration} is not null and ${t.expiresAt} is not null
        and ${t.expiresAt} > ${t.createdAt}))
  `),
]).enableRLS();

const document = () => ({
  ...revision(), lineId: uuid("line_id").notNull(), document: jsonb("document").$type<IndustryDocument>().notNull(),
  effectKey: text("effect_key").notNull(),
});
const purchase = () => ({
  ...document(), lineVersion: integer("line_version").notNull(), lineNo: integer("line_no").notNull(),
  source: jsonb("source").$type<QuoteEvidence>().notNull(), originalSku: text("original_sku"), sku: text("sku").notNull(),
  quantity: integer("quantity").notNull(), acceptedQuantity: integer("accepted_quantity").notNull(),
  unit: text("unit").notNull(), outcome: text("outcome").$type<IndustrySelection["outcome"]>().notNull(),
  status: text("status").$type<IndustryLineStatus>().notNull(), reason: text("reason"),
  evidence: jsonb("evidence").$type<QuoteEvidence>(), digest: text("digest").notNull(), updatedAt: updated(),
});
export const industryLines = industry.table("lines", purchase(), (t) => [
  primaryKey({ columns: [t.companyId, t.quoteId, t.batchId, t.lineId] }),
  foreignKey({ name: "industry_line_batch_fk", columns: [t.companyId, t.quoteId, t.batchId], foreignColumns: [...batchColumns] }),
  foreignKey({
    name: "industry_source_line_fk", columns: [t.companyId, t.quoteId, t.lineId],
    foreignColumns: [quoteLines.companyId, quoteLines.quoteId, quoteLines.id],
  }),
  foreignKey({
    name: "industry_signed_version_fk", columns: [t.companyId, t.quoteId, t.lineId, t.lineVersion],
    foreignColumns: [quoteLineHistory.companyId, quoteLineHistory.quoteId, quoteLineHistory.lineId, quoteLineHistory.lineVersion],
  }),
  index("industry_source_allocations").on(t.companyId, t.quoteId, t.lineId),
  uniqueIndex("industry_purchase_effect").on(t.companyId, t.effectKey).where(sql`${t.status} <> 'failed'`),
  check("industry_purchase_check", sql`
    ${t.quantity} > 0 and ${t.acceptedQuantity} > 0 and ${t.outcome} in ('verified','unknown')
    and ${t.digest} ~ '^[0-9a-f]{64}$' and ${t.status} in ('registered','unknown','failed')
    and (${t.status} = 'failed' or (${t.quantity} <= ${t.acceptedQuantity} and ${t.originalSku} is not null))
  `),
]).enableRLS();

const lineColumns = [industryLines.companyId, industryLines.quoteId, industryLines.batchId, industryLines.lineId] as const;
export const industryLineHistory = industry.table("line_history", purchase(), (t) => [
  primaryKey({ columns: [t.companyId, t.quoteId, t.batchId, t.lineId, t.batchVersion] }),
  foreignKey({
    name: "industry_line_history_fk", columns: [t.companyId, t.quoteId, t.batchId, t.lineId],
    foreignColumns: [...lineColumns],
  }),
]).enableRLS();

export const industryArrivals = industry.table("arrivals", {
  ...document(), id: identity(), quantity: integer("quantity").notNull(),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  unique("industry_arrival_scope").on(t.companyId, t.quoteId, t.batchId, t.lineId, t.id),
  foreignKey({
    name: "industry_arrival_line_fk", columns: [t.companyId, t.quoteId, t.batchId, t.lineId],
    foreignColumns: [...lineColumns],
  }),
  unique("industry_arrival_effect").on(t.companyId, t.effectKey),
  check("industry_arrival_quantity", sql`${t.quantity} > 0`),
]).enableRLS();

export const industryInspections = industry.table("inspections", {
  ...document(), id: identity(), arrivalId: uuid("arrival_id").notNull(),
  qualified: integer("qualified").notNull(), rejected: integer("rejected").notNull(),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  foreignKey({
    name: "industry_inspection_arrival_fk", columns: [t.companyId, t.quoteId, t.batchId, t.lineId, t.arrivalId],
    foreignColumns: [industryArrivals.companyId, industryArrivals.quoteId, industryArrivals.batchId,
      industryArrivals.lineId, industryArrivals.id],
  }),
  index("industry_inspection_scope").on(t.companyId, t.batchId, t.arrivalId),
  unique("industry_inspection_effect").on(t.companyId, t.effectKey),
  check("industry_inspected_quantity", sql`
    ${t.qualified} >= 0 and ${t.rejected} >= 0 and ${t.qualified}::bigint + ${t.rejected} between 1 and 2147483647
  `),
]).enableRLS();

export const industryReports = industry.table("reports", {
  ...revision(), id: identity(), dueAt: time("due_at").notNull(),
  status: text("status").$type<IndustryReportEvent["status"]>().notNull(), minutes: integer("minutes"),
  correction: text("correction").$type<IndustryReportEvent["correction"]>(),
  reason: text("reason").$type<IndustryReportEvent["reason"]>(),
  evidence: jsonb("evidence").$type<QuoteEvidence>(),
  snapshot: jsonb("snapshot").$type<IndustryReportSnapshot>().notNull(),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  foreignKey({ name: "industry_report_batch_fk", columns: [t.companyId, t.quoteId, t.batchId], foreignColumns: [...batchColumns] }),
  unique("industry_report_version").on(t.companyId, t.batchId, t.batchVersion),
  index("industry_report_period").on(t.companyId, t.batchId, t.dueAt, t.batchVersion),
  check("industry_report_check", sql`
    (${t.status} = 'submitted' and ${t.minutes} is not null and ${t.minutes} between 0 and 10080
      and ${t.reason} is null and (${t.correction} is null or (${t.correction} in ('missing','quantity','document','quality')
        and ${t.evidence} is not null)))
    or (${t.minutes} is null and ${t.correction} is null and ${t.evidence} is null and
      ((${t.status} = 'accepted' and ${t.reason} is null)
        or (${t.status} = 'returned' and ${t.reason} is not null and ${t.reason} in ('missing','quantity','document','quality'))))
  `),
]).enableRLS();

export const industryReceipts = industry.table("receipts", {
  ...revision(), id: identity(), idempotencyKey: text("idempotency_key").notNull(),
  requestHash: text("request_hash").notNull(),
  action: text("action").$type<Exclude<IndustryCommand["action"], "preflight" | "preflightRetry">>().notNull(),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  foreignKey({ name: "industry_receipt_batch_fk", columns: [t.companyId, t.quoteId, t.batchId], foreignColumns: [...batchColumns] }),
  unique("industry_receipt_key").on(t.companyId, t.actorUserId, t.idempotencyKey),
  unique("industry_receipt_version").on(t.companyId, t.batchId, t.batchVersion),
  check("industry_receipt_check", sql`
    ${t.action} in ('confirm','retry','reconcile','assign','receive','inspect','submitReport','reviewReport')
    and ${t.requestHash} ~ '^[0-9a-f]{64}$' and ${t.idempotencyKey} ~ '^[A-Za-z0-9._:-]{1,128}$'
  `),
]).enableRLS();
