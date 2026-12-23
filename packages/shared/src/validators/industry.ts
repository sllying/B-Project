import { z } from "zod";
import { quoteEvidenceSchema, quoteIdempotencyKeySchema, quoteLineSchema } from "./quotes.js";
import { coordinationRevisionSchema } from "./coordination.js";

const id = z.string().uuid().toLowerCase();
const userId = z.string().trim().min(1).max(255).regex(/^[^\u0000-\u001f\u007f]+$/u);
const timestamp = z.string().datetime({ offset: true });
const count = z.number().int().nonnegative();
const version = count.positive().max(2147483647);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const code = z.string().trim().max(120).regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/);
const reason = z.string().min(1).max(500).nullable();
const issueCode = z.enum(["missing", "quantity", "document", "quality"]);
const minutes = count.max(10080);
const { sku, unit } = quoteLineSchema.shape;
export const industryIdempotencyKeySchema = quoteIdempotencyKeySchema;
export const industryRevisionSchema = coordinationRevisionSchema;

// References are opaque internal identifiers. They are never fetched or rendered as links.
export const industryEvidenceSchema = quoteEvidenceSchema.extend({ source: code, version: code });
export const industryDocumentSchema = z.strictObject({
  system: code, number: code, position: code, evidence: industryEvidenceSchema,
});

// Evidence revisions, batch, request, operator and command do not change document identity.
export function industryDocumentIdentity(document: IndustryDocument): string {
  return JSON.stringify([document.system, document.number, document.position].map(
    (part) => part.trim().toUpperCase().replace(/^0+(?=\d+$)/, ""),
  ));
}

export const industryRoleSchema = z.enum(["follow", "receive", "inspect", "review"]);
export const industryAssignmentSchema = z.strictObject({ role: industryRoleSchema, userId, expiresAt: timestamp });
// Only the owner sees inactive holders for reassignment. Keep the original deadline
// even when the member has rejoined with the same user ID and a new generation.
export const industryBatchAssignmentSchema = industryAssignmentSchema.extend({ inactive: z.literal(true).optional() });
export const industryScheduleSchema = z.strictObject({
  timeZone: z.string().min(1).max(80).regex(/^[A-Za-z0-9_+/-]+$/),
  weekday: count.max(6), hour: count.max(23), minute: count.max(59),
  template: z.enum(["outstanding", "quality"]), escalateAfterHours: count.max(168), endsAt: timestamp,
});
export const industrySelectionSchema = z.strictObject({
  lineId: id, lineVersion: version, originalSku: sku.nullable(), sku, quantity: version, unit,
  document: industryDocumentSchema, outcome: z.enum(["verified", "unknown"]),
});
const opening = {
  quoteId: id, quoteVersion: version, schedule: industryScheduleSchema,
  assignments: z.array(industryAssignmentSchema).length(4).refine(
    (items) => new Set(items.map((item) => item.role)).size === industryRoleSchema.options.length,
  ),
  lines: z.array(industrySelectionSchema).min(1).max(500).refine(
    (items) => items.length === new Set(items.map((item) => item.lineId)).size,
  ),
};
const batch = { quoteId: id, batchId: id, expectedVersion: version };
const retry = { ...batch, line: industrySelectionSchema };
const fact = { ...batch, lineId: id, document: industryDocumentSchema };
const period = { ...batch, dueAt: timestamp };
export const industryCommandSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("preflight"), ...opening }),
  z.strictObject({ action: z.literal("confirm"), ...opening, digest }),
  z.strictObject({ action: z.literal("preflightRetry"), ...retry }),
  z.strictObject({ action: z.literal("retry"), ...retry, digest }),
  z.strictObject({
    action: z.literal("reconcile"), ...batch, lineId: id, outcome: z.enum(["verified", "not_executed"]),
    evidence: industryEvidenceSchema,
  }),
  z.strictObject({
    action: z.literal("assign"), ...batch, role: industryRoleSchema,
    userId: userId.nullable(), expiresAt: timestamp.nullable(),
  }).refine((item) => (item.userId === null) === (item.expiresAt === null)),
  z.strictObject({ action: z.literal("receive"), ...fact, quantity: version }),
  z.strictObject({
    action: z.literal("inspect"), ...fact, arrivalId: id, qualified: count, rejected: count,
  }).refine((item) => item.qualified + item.rejected > 0 && item.qualified + item.rejected <= 2147483647),
  z.strictObject({
    action: z.literal("submitReport"), ...period, minutes, correction: issueCode.nullable(),
    evidence: industryEvidenceSchema.nullable(),
  }).refine((item) => item.correction === null || item.evidence !== null),
  z.strictObject({
    action: z.literal("reviewReport"), ...period, decision: z.enum(["accept", "return"]), reason: issueCode.nullable(),
  }).refine((item) => (item.decision === "return") === (item.reason !== null)),
]);

export const industryPreflightSchema = z.strictObject({
  digest, lines: z.array(z.strictObject({ lineId: id, status: z.enum(["ready", "failed"]), reason })).min(1),
});
export const industryReceiptSchema = z.strictObject({ id, batchId: id, version, replayed: z.boolean() });
export const industryResultSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.enum(["preflight", "preflightRetry"]), preflight: industryPreflightSchema }),
  z.strictObject({
    action: z.enum(["confirm", "retry", "reconcile", "assign", "receive", "inspect", "submitReport", "reviewReport"]),
    receipt: industryReceiptSchema,
  }),
]);

const actor = { batchVersion: version, actorUserId: userId, createdAt: timestamp };
const inspection = { qualified: count, rejected: count };
const balance = { ...inspection, received: count, pending: count, outstanding: count };
export const industryInspectionSchema = z.strictObject({ id, ...actor, document: industryDocumentSchema, ...inspection });
export const industryArrivalSchema = z.strictObject({
  id, ...actor, document: industryDocumentSchema, quantity: version, pending: count,
  inspections: z.array(industryInspectionSchema),
});
export const industryReconciliationSchema = z.strictObject({ ...balance, arrivals: z.array(industryArrivalSchema) });
export const industryTotalSchema = z.strictObject({ ...balance, unit, ordered: count });

// P1 source retains its own reference format. originalSku is kept separate and may be absent on legacy lines.
export const industryQuoteLineSchema = z.strictObject({
  lineId: id, lineVersion: version, lineNo: version, source: quoteEvidenceSchema,
  originalSku: sku.nullable(), sku, quantity: version, unit,
});
export const industryLineStatusSchema = z.enum(["registered", "unknown", "failed"]);
export const industryLineHistorySchema = industrySelectionSchema.extend({
  status: industryLineStatusSchema, reason, evidence: industryEvidenceSchema.nullable(),
  batchVersion: version, actorUserId: userId, updatedAt: timestamp,
});
export const industryLineSchema = industryLineHistorySchema.extend({
  lineNo: version, source: quoteEvidenceSchema, acceptedQuantity: version,
  reconciliation: industryReconciliationSchema.nullable(), history: z.array(industryLineHistorySchema),
});

export const industryReportSnapshotSchema = z.strictObject({
  registered: count, failed: count, unknown: count, totals: z.array(industryTotalSchema),
});
export const industryReportEventSchema = z.strictObject({
  id, ...actor, status: z.enum(["submitted", "returned", "accepted"]), minutes: minutes.nullable(),
  correction: issueCode.nullable(), reason: issueCode.nullable(), evidence: industryEvidenceSchema.nullable(),
  snapshot: industryReportSnapshotSchema,
});
export const industryPeriodSchema = z.strictObject({
  dueAt: timestamp, status: z.enum(["pending", "overdue", "returned", "submitted", "accepted"]),
  escalated: z.boolean(), changed: z.boolean(), canSubmit: z.boolean(), canReview: z.boolean(),
  history: z.array(industryReportEventSchema),
});
export const industryReportSummarySchema = z.strictObject({
  due: count, submitted: count, accepted: count, overdue: count, returned: count, awaitingReview: count,
  rate: z.number().min(0).max(1).nullable(), nextDueAt: timestamp.nullable(), nextSubmitAt: timestamp.nullable(),
  reviewable: count,
});
export const industryReportSchema = industryReportSummarySchema.extend({ periods: z.array(industryPeriodSchema) });
export const industryBatchSummarySchema = industryReportSnapshotSchema.extend({
  id, quoteId: id, issueId: id, version, roles: z.array(industryRoleSchema), createdAt: timestamp,
  timeZone: industryScheduleSchema.shape.timeZone, report: industryReportSummarySchema.nullable(),
});
export const industryBatchSchema = industryBatchSummarySchema.extend({
  quoteVersion: version, assignments: z.array(industryBatchAssignmentSchema), schedule: industryScheduleSchema,
  lines: z.array(industryLineSchema), report: industryReportSchema.nullable(),
});
const viewer = {
  companyId: id, viewerRevision: industryRevisionSchema, accessExpiresAt: timestamp.nullable(), canManage: z.boolean(),
};
export const industryBoardSchema = z.strictObject({ ...viewer, batches: z.array(industryBatchSummarySchema) });
export const industryDetailSchema = z.strictObject({
  ...viewer, issueId: id, quoteId: id, quoteVersion: version, lines: z.array(industryQuoteLineSchema),
  candidates: z.array(z.strictObject({ userId, name: z.string() })), batches: z.array(industryBatchSchema),
}).refine((detail) => detail.canManage || detail.batches.every((batch) =>
  batch.assignments.every((assignment) => !assignment.inactive)));

export type IndustryDocument = z.infer<typeof industryDocumentSchema>;
export type IndustryRole = z.infer<typeof industryRoleSchema>;
export type IndustryAssignment = z.infer<typeof industryAssignmentSchema>;
export type IndustryBatchAssignment = z.infer<typeof industryBatchAssignmentSchema>;
export type IndustrySchedule = z.infer<typeof industryScheduleSchema>;
export type IndustrySelection = z.infer<typeof industrySelectionSchema>;
export type IndustryCommand = z.infer<typeof industryCommandSchema>;
export type IndustryPreflight = z.infer<typeof industryPreflightSchema>;
export type IndustryReceipt = z.infer<typeof industryReceiptSchema>;
export type IndustryResult = z.infer<typeof industryResultSchema>;
export type IndustryInspection = z.infer<typeof industryInspectionSchema>;
export type IndustryArrival = z.infer<typeof industryArrivalSchema>;
export type IndustryReconciliation = z.infer<typeof industryReconciliationSchema>;
export type IndustryTotal = z.infer<typeof industryTotalSchema>;
export type IndustryQuoteLine = z.infer<typeof industryQuoteLineSchema>;
export type IndustryLineStatus = z.infer<typeof industryLineStatusSchema>;
export type IndustryLineHistory = z.infer<typeof industryLineHistorySchema>;
export type IndustryLine = z.infer<typeof industryLineSchema>;
export type IndustryReportSnapshot = z.infer<typeof industryReportSnapshotSchema>;
export type IndustryReportEvent = z.infer<typeof industryReportEventSchema>;
export type IndustryPeriod = z.infer<typeof industryPeriodSchema>;
export type IndustryReportSummary = z.infer<typeof industryReportSummarySchema>;
export type IndustryReport = z.infer<typeof industryReportSchema>;
export type IndustryBatchSummary = z.infer<typeof industryBatchSummarySchema>;
export type IndustryBatch = z.infer<typeof industryBatchSchema>;
export type IndustryBoard = z.infer<typeof industryBoardSchema>;
export type IndustryDetail = z.infer<typeof industryDetailSchema>;
