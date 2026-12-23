import { z } from "zod";
import { coordinationIdempotencyKeySchema, coordinationRevisionSchema } from "./coordination.js";

const id = z.string().uuid().toLowerCase();
const userId = z.string().min(1).max(255).regex(/^[^\u0000-\u001f\u007f]+$/u);
const timestamp = z.string().datetime({ offset: true });
const count = z.number().int().nonnegative().max(2147483647);
const version = count.positive();
const label = z.string().trim().min(1).max(160).regex(/^[^\u0000-\u001f\u007f]+$/u);
const digest = coordinationRevisionSchema;
export const executionIdempotencyKeySchema = coordinationIdempotencyKeySchema;

// Canonical unsigned integer strings everywhere, including JSON in PostgreSQL.
export const EXECUTION_UNITS_PER_POINT = 1_000_000n;
export const executionUnitsSchema = z.string().regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine((value) => value.length < 19 || value <= "9223372036854775807");
const positive = executionUnitsSchema.refine((value) => value !== "0");

// Private operator input and database format. Never a board command.
export const executionPricingSchema = z.strictObject({
  usage: z.literal("decision_totals"), rounding: z.literal("ceil"),
  inputUnitsPerMillion: positive, outputUnitsPerMillion: positive,
  estimatedInputTokens: version, estimatedOutputTokens: version, maxInputTokens: version, maxOutputTokens: version,
}).refine((p) => p.estimatedInputTokens <= p.maxInputTokens && p.estimatedOutputTokens <= p.maxOutputTokens);
export type ExecutionPricing = z.infer<typeof executionPricingSchema>;

// No user-defined prompts, task identifiers, prose, exact timestamps or prices.
const remaining = z.enum(["overdue", "within_day", "within_week", "later"]);
export const executionInputSchema = z.strictObject({
  status: z.enum(["assigned", "active", "waiting", "paused", "submitted"]),
  inputCount: count, blockerCount: count, pendingHelpCount: count, followUpCount: count,
  nextCheckin: remaining, finalDeadline: remaining,
});
export const executionCandidateSchema = z.strictObject({
  risk: z.enum(["low", "medium", "high"]),
  nextStep: z.enum(["check_inputs", "resolve_blockers", "follow_up", "request_help", "review_progress", "prepare_review"]),
});
export const executionPreviewSchema = z.strictObject({
  input: executionInputSchema, purpose: z.literal("card_risk"), recipient: label, processingLocation: label,
  provider: label, model: label, rateVersion: version, estimatedUnits: executionUnitsSchema, maxUnits: positive,
  reconciliationSeconds: version, expiresAt: timestamp, digest,
}).refine((v) => v.estimatedUnits.length === v.maxUnits.length
  ? v.estimatedUnits <= v.maxUnits : v.estimatedUnits.length < v.maxUnits.length);
export const executionStatusSchema = z.enum([
  "requested", "approved", "running", "unknown", "succeeded", "failed", "cancelled", "expired",
]);
export const executionSettlementSchema = z.enum(["none", "held", "settled", "released", "reversed"]);
export const executionBlockReasonSchema = z.enum([
  "disabled", "subscription", "connection", "route", "rate", "wallet", "budget", "native_budget", "risk",
  "seats", "member", "card", "permission", "expired", "changed", "pending", "unknown",
]);
export const executionScopeSchema = z.enum(["company", "department", "role", "goal", "group", "task", "member"]);
const scope = { scope: executionScopeSchema, scopeId: userId };
const card = { issueId: id, expectedVersion: version };
const target = { ...card, effectId: id, effectVersion: version };
const review = z.enum(["verify", "return"]);

// The preview binds the entire authorization. A client can confirm that digest
// but can never choose a tariff, provider, usage, spending exception or payload.
export const executionCommandSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("authorize"), ...card, digest, expiresAt: timestamp }),
  z.strictObject({ action: z.literal("approve"), ...target, digest }),
  z.strictObject({ action: z.literal("cancel"), ...target }),
  z.strictObject({ action: z.literal("execute"), ...target, digest }),
  z.strictObject({ action: z.literal("review"), ...target, decision: review }),
  z.strictObject({ action: z.literal("setBudget"), expectedVersion: count, ...scope, limitUnits: executionUnitsSchema }),
]);

const viewer = { companyId: id, userId, viewerRevision: coordinationRevisionSchema, accessExpiresAt: timestamp.nullable() };
export const executionEffectSchema = z.strictObject({
  id, version, status: executionStatusSchema, createdAt: timestamp, expiresAt: timestamp,
  preview: executionPreviewSchema, candidate: executionCandidateSchema.nullable(), decision: review.nullable(),
  settlement: executionSettlementSchema, chargedUnits: executionUnitsSchema.nullable(), reconcileBy: timestamp.nullable(),
  invocationId: id.nullable(), receiptId: id,
});
export const executionCardSchema = z.strictObject({
  ...viewer, ...card, blockers: z.array(executionBlockReasonSchema),
  remainingUnits: executionUnitsSchema.nullable(),
  preview: executionPreviewSchema.nullable(), effect: executionEffectSchema.nullable(),
  actions: z.array(z.enum(["authorize", "approve", "cancel", "execute", "review"])),
});
const balance = {
  issuedUnits: executionUnitsSchema, availableUnits: executionUnitsSchema, heldUnits: executionUnitsSchema,
  spentUnits: executionUnitsSchema, expiredUnits: executionUnitsSchema,
};
export const executionSubscriptionSchema = z.strictObject({
  version, plan: label, status: z.enum(["active", "suspended", "expired", "scheduled"]),
  validFrom: timestamp, expiresAt: timestamp, memberLimit: count, memberCount: count, agentLimit: count, agentCount: count,
});
export const executionWalletSchema = z.strictObject({
  ...balance, batches: z.array(z.strictObject({
    ...balance, id, source: label, purpose: z.literal("card_risk"), validFrom: timestamp, expiresAt: timestamp,
    cancellationPolicy: label,
  })),
});
export const executionBudgetSchema = z.strictObject({
  ...scope, version, limitUnits: executionUnitsSchema, heldUnits: executionUnitsSchema, spentUnits: executionUnitsSchema,
  level: z.enum(["normal", "warning", "stopped"]),
});
export const executionLedgerKindSchema = z.enum(["grant", "hold", "settle", "release", "expire", "reverse"]);
export const executionLedgerEntrySchema = z.strictObject({
  id, batchId: id, kind: executionLedgerKindSchema, units: positive, createdAt: timestamp,
  effectId: id.nullable(), receiptId: id.nullable(), invocationId: id.nullable(), originalId: id.nullable(),
});
export const executionBoardSchema = z.strictObject({
  ...viewer, canManage: z.boolean(), blockers: z.array(executionBlockReasonSchema),
  budgetOptions: z.array(z.strictObject({ ...scope, label: z.string().min(1) })),
  seatOptions: z.array(z.strictObject({
    kind: z.enum(["member", "agent"]), id: userId, name: z.string(), handoff: z.enum(["pending", "unknown"]),
  })),
  asOf: timestamp, ledgerTruncated: z.boolean(),
  subscription: executionSubscriptionSchema.nullable(), wallet: executionWalletSchema.nullable(),
  budgets: z.array(executionBudgetSchema), ledger: z.array(executionLedgerEntrySchema),
  members: z.array(z.strictObject({ userId, name: z.string() })),
});
export const executionReceiptSchema = z.strictObject({ id });
export const executionWriteResultSchema = z.strictObject({
  board: executionBoardSchema, receipt: executionReceiptSchema.extend({ replayed: z.boolean() }),
});

export type ExecutionInput = z.infer<typeof executionInputSchema>;
export type ExecutionCandidate = z.infer<typeof executionCandidateSchema>;
export type ExecutionPreview = z.infer<typeof executionPreviewSchema>;
export type ExecutionStatus = z.infer<typeof executionStatusSchema>;
export type ExecutionSettlement = z.infer<typeof executionSettlementSchema>;
export type ExecutionBlockReason = z.infer<typeof executionBlockReasonSchema>;
export type ExecutionScope = z.infer<typeof executionScopeSchema>;
export type ExecutionCommand = z.infer<typeof executionCommandSchema>;
export type ExecutionAction = ExecutionCommand["action"];
export type ExecutionEffect = z.infer<typeof executionEffectSchema>;
export type ExecutionCard = z.infer<typeof executionCardSchema>;
export type ExecutionSubscription = z.infer<typeof executionSubscriptionSchema>;
export type ExecutionWallet = z.infer<typeof executionWalletSchema>;
export type ExecutionBudget = z.infer<typeof executionBudgetSchema>;
export type ExecutionLedgerKind = z.infer<typeof executionLedgerKindSchema>;
export type ExecutionLedgerEntry = z.infer<typeof executionLedgerEntrySchema>;
export type ExecutionBoard = z.infer<typeof executionBoardSchema>;
export type ExecutionReceipt = z.infer<typeof executionReceiptSchema>;
export type ExecutionWriteResult = z.infer<typeof executionWriteResultSchema>;
