import type {
  ExecutionAction, ExecutionCandidate, ExecutionLedgerKind, ExecutionPreview, ExecutionPricing,
  ExecutionScope, ExecutionSettlement, ExecutionStatus,
} from "@paperclipai/shared";
import { sql } from "drizzle-orm";
import {
  bigint, boolean, check, foreignKey, index, integer, jsonb, numeric, pgSchema, primaryKey,
  text, timestamp, unique, uniqueIndex, uuid,
} from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { coordinationCards } from "./coordination.js";
import { decisionInvocations } from "./decision_models.js";
import { projects } from "./projects.js";

// 0524 adds FORCE RLS, role grants, deferred receipt checks, the native seat
// guards and the only permitted paths for mutating credit balances.
export const metering = pgSchema("metering");
const time = (name: string) => timestamp(name, { withTimezone: true });
const company = () => uuid("company_id").notNull().references(() => companies.id);
const created = () => time("created_at").notNull().defaultNow();
const identity = () => ({ companyId: company(), id: uuid("id").defaultRandom().notNull(), createdAt: created() });
const units = (name: string) => bigint(name, { mode: "bigint" });
const cents = (name: string) => numeric(name, { precision: 24, scale: 7 });
const versioned = () => ({
  ...identity(), version: integer("version").notNull().default(1), updatedAt: time("updated_at").notNull().defaultNow(),
});
const official = () => ({
  ...identity(), operationId: uuid("operation_id").notNull(), version: integer("version").notNull(),
  validFrom: time("valid_from").notNull(), expiresAt: time("expires_at").notNull(), enabled: boolean("enabled").notNull(),
});

export const executionOperations = metering.table("operations", {
  ...identity(), kind: text("kind").$type<"subscribe" | "rate" | "grant" | "reverse" | "bill">().notNull(),
  issuerUserId: text("issuer_user_id").notNull(), ownerUserId: text("owner_user_id").notNull(),
  evidenceHash: text("evidence_hash").notNull(), payloadHash: text("payload_hash").notNull(),
  details: jsonb("details").$type<Record<string, unknown>>().notNull(),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  unique("operations_evidence_uq").on(t.companyId, t.evidenceHash),
  check("operations_proof", sql`kind in ('subscribe','rate','grant','reverse','bill') and issuer_user_id <> owner_user_id
    and evidence_hash ~ '^[0-9a-f]{64}$' and payload_hash ~ '^[0-9a-f]{64}$' and jsonb_typeof(details) = 'object'`),
]).enableRLS();

export const executionSubscriptions = metering.table("subscriptions", {
  ...official(), plan: text("plan").notNull(), periodKey: text("period_key").notNull(),
  memberLimit: integer("member_limit").notNull(), agentLimit: integer("agent_limit").notNull(),
  riskLimitCents: cents("risk_limit_cents").notNull(), terms: jsonb("terms").$type<Record<string, unknown>>().notNull(),
  departmentByUserId: jsonb("department_by_user_id").$type<Record<string, string>>().notNull(),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  unique("subscriptions_version_uq").on(t.companyId, t.version),
  unique("subscriptions_operation_uq").on(t.companyId, t.operationId),
  foreignKey({ columns: [t.companyId, t.operationId], foreignColumns: [executionOperations.companyId, executionOperations.id] }),
  check("subscriptions_valid", sql`version > 0 and valid_from < expires_at and length(trim(period_key)) > 0
    and length(trim(plan)) > 0 and member_limit >= 0 and agent_limit >= 0 and risk_limit_cents >= 0
    and risk_limit_cents <> 'NaN' and jsonb_typeof(department_by_user_id) = 'object' and jsonb_typeof(terms) = 'object'`),
]).enableRLS();

export const executionRates = metering.table("rates", {
  ...official(), connectionId: uuid("connection_id").notNull(), grantId: uuid("grant_id").notNull(),
  provider: text("provider").notNull(), model: text("model").notNull(), recipient: text("recipient").notNull(),
  processingLocation: text("processing_location").notNull(), reconciliationSeconds: integer("reconciliation_seconds").notNull(),
  maxCostCents: cents("max_cost_cents").notNull(), pricing: jsonb("pricing").$type<ExecutionPricing>().notNull(),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  unique("rates_version_uq").on(t.companyId, t.version),
  unique("rates_operation_uq").on(t.companyId, t.operationId),
  foreignKey({ columns: [t.companyId, t.operationId], foreignColumns: [executionOperations.companyId, executionOperations.id] }),
  check("rates_valid", sql`version > 0 and valid_from < expires_at and reconciliation_seconds > 0
    and max_cost_cents > 0 and max_cost_cents <> 'NaN' and jsonb_typeof(pricing) = 'object'
    and pricing @> '{"usage":"decision_totals","rounding":"ceil"}'::jsonb`),
]).enableRLS();

export const executionReceipts = metering.table("receipts", {
  ...identity(), actorUserId: text("actor_user_id").notNull(), membershipGeneration: uuid("membership_generation").notNull(),
  idempotencyKey: text("idempotency_key").notNull(), requestHash: text("request_hash").notNull(),
  action: text("action").$type<ExecutionAction>().notNull(), targetId: uuid("target_id").notNull(),
  version: integer("version").notNull(), issueId: uuid("issue_id"),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  unique("execution_receipt_key_uq").on(t.companyId, t.actorUserId, t.idempotencyKey),
  unique("execution_receipt_action_uq").on(t.companyId, t.targetId, t.version),
  foreignKey({ columns: [t.companyId, t.issueId], foreignColumns: [coordinationCards.companyId, coordinationCards.issueId] }),
  check("execution_command_valid", sql`version > 0 and request_hash ~ '^[0-9a-f]{64}$'
    and idempotency_key ~ '^[A-Za-z0-9._:-]{1,128}$' and (issue_id is null) = (action = 'setBudget')
    and action in ('authorize','approve','cancel','execute','review','setBudget')`),
]).enableRLS();

export const executionWallets = metering.table("wallets", {
  companyId: company().primaryKey(), createdAt: created(),
}).enableRLS();

export const executionBudgets = metering.table("budgets", {
  ...versioned(), scope: text("scope").$type<ExecutionScope>().notNull(), scopeId: text("scope_id").notNull(),
  receiptId: uuid("receipt_id").notNull(), limitUnits: units("limit_units").notNull(),
  heldUnits: units("held_units").notNull().default(sql`0`), spentUnits: units("spent_units").notNull().default(sql`0`),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  unique("budgets_scope_uq").on(t.companyId, t.scope, t.scopeId),
  foreignKey({ name: "budgets_receipt_fk", columns: [t.companyId, t.receiptId],
    foreignColumns: [executionReceipts.companyId, executionReceipts.id] }),
  check("budget_limits", sql`version > 0 and scope in ('company','member','department','role','goal','group','task')
    and length(trim(scope_id)) > 0 and held_units >= 0 and spent_units >= 0 and limit_units >= 0`),
]).enableRLS();

export const executionBatches = metering.table("batches", {
  ...identity(), subscriptionId: uuid("subscription_id").notNull(), operationId: uuid("operation_id").notNull(),
  entitlementKey: text("entitlement_key").notNull(), periodKey: text("period_key").notNull(), source: text("source").notNull(),
  purpose: text("purpose").$type<"card_risk">().notNull(), cancellationPolicy: text("cancellation_policy").notNull(),
  validFrom: time("valid_from").notNull(), expiresAt: time("expires_at").notNull(),
  issuedUnits: units("issued_units").notNull(), availableUnits: units("available_units").notNull(),
  heldUnits: units("held_units").notNull().default(sql`0`), spentUnits: units("spent_units").notNull().default(sql`0`),
  expiredUnits: units("expired_units").notNull().default(sql`0`),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  foreignKey({ columns: [t.companyId], foreignColumns: [executionWallets.companyId] }),
  foreignKey({ name: "batches_subscription_fk", columns: [t.companyId, t.subscriptionId],
    foreignColumns: [executionSubscriptions.companyId, executionSubscriptions.id] }),
  foreignKey({ columns: [t.companyId, t.operationId], foreignColumns: [executionOperations.companyId, executionOperations.id] }),
  unique("batches_grant_uq").on(t.companyId, t.operationId),
  unique("batches_period_uq").on(t.companyId, t.entitlementKey, t.periodKey),
  index("batches_fefo_idx").on(t.companyId, t.expiresAt, t.id),
  check("batches_balanced", sql`issued_units > 0 and available_units >= 0 and held_units >= 0
    and spent_units >= 0 and expired_units >= 0 and issued_units = available_units + held_units + spent_units + expired_units`),
  check("batches_valid", sql`purpose = 'card_risk' and valid_from < expires_at and length(trim(entitlement_key)) > 0
    and length(trim(period_key)) > 0 and length(trim(source)) > 0 and length(trim(cancellation_policy)) > 0`),
]).enableRLS();

export const executionEffects = metering.table("effects", {
  ...versioned(), issueId: uuid("issue_id").notNull(), cardVersion: integer("card_version").notNull(),
  userId: text("user_id").notNull(), generation: uuid("generation").notNull(), actorRevision: text("actor_revision").notNull(),
  effectKey: text("effect_key").notNull(), status: text("status").$type<ExecutionStatus>().notNull().default("requested"),
  preview: jsonb("preview").$type<ExecutionPreview>().notNull(), expiresAt: time("expires_at").notNull(),
  subscriptionId: uuid("subscription_id").notNull(), rateId: uuid("rate_id").notNull(),
  receiptId: uuid("receipt_id").notNull(), approvalReceiptId: uuid("approval_receipt_id"),
  consumeReceiptId: uuid("consume_receipt_id"), reviewReceiptId: uuid("review_receipt_id"),
  approverUserId: text("approver_user_id"), approverGeneration: uuid("approver_generation"),
  approverRevision: text("approver_revision"), approvedAt: time("approved_at"), consumedAt: time("consumed_at"),
  invocationId: uuid("invocation_id").references(() => decisionInvocations.id),
  initiatorDepartmentId: uuid("initiator_department_id").notNull(), executorDepartmentId: uuid("executor_department_id").notNull(),
  costDepartmentId: uuid("cost_department_id").notNull(),
  budgetScopes: jsonb("budget_scopes").$type<Array<{ scope: ExecutionScope; scopeId: string }>>().notNull(),
  estimatedUnits: units("estimated_units").notNull(), maxUnits: units("max_units").notNull(),
  maxCostCents: cents("max_cost_cents").notNull(), inputTokens: integer("input_tokens"), outputTokens: integer("output_tokens"),
  settlement: text("settlement").$type<ExecutionSettlement>().notNull().default("none"),
  chargedUnits: units("charged_units"), reconcileBy: time("reconcile_by"),
  candidate: jsonb("candidate").$type<ExecutionCandidate>(), decision: text("decision").$type<"verify" | "return">(),
  reviewerUserId: text("reviewer_user_id"), reviewedAt: time("reviewed_at"),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  foreignKey({ name: "effect_card_fk", columns: [t.companyId, t.issueId],
    foreignColumns: [coordinationCards.companyId, coordinationCards.issueId] }),
  foreignKey({ name: "effect_subscription_fk", columns: [t.companyId, t.subscriptionId],
    foreignColumns: [executionSubscriptions.companyId, executionSubscriptions.id] }),
  foreignKey({ name: "effect_rate_fk", columns: [t.companyId, t.rateId], foreignColumns: [executionRates.companyId, executionRates.id] }),
  ...[t.receiptId, t.approvalReceiptId, t.consumeReceiptId, t.reviewReceiptId].map((column) =>
    foreignKey({ name: "effect_" + column.name + "_fk", columns: [t.companyId, column],
      foreignColumns: [executionReceipts.companyId, executionReceipts.id] })),
  unique("effect_call_uq").on(t.companyId, t.id, t.invocationId),
  ...[t.initiatorDepartmentId, t.executorDepartmentId, t.costDepartmentId].map((column) =>
    foreignKey({ name: "effect_" + column.name + "_fk", columns: [t.companyId, column],
      foreignColumns: [projects.companyId, projects.id] })),
  unique("effect_invocation_uq").on(t.invocationId),
  uniqueIndex("effect_card_once").on(t.companyId, t.issueId, t.cardVersion)
    .where(sql`status not in ('cancelled','expired') or consumed_at is not null`),
  uniqueIndex("effect_key_once").on(t.companyId, t.effectKey)
    .where(sql`status not in ('cancelled','expired') or consumed_at is not null`),
  uniqueIndex("effect_pending_once").on(t.companyId, t.issueId).where(sql`settlement = 'held'`),
  index("effect_due_idx").on(t.reconcileBy, t.id).where(sql`settlement = 'held'`),
  check("effect_authorization", sql`version > 0 and card_version > 0 and expires_at > created_at
    and effect_key ~ '^[0-9a-f]{64}$' and actor_revision ~ '^[0-9a-f]{64}$'
    and num_nonnulls(approved_at, approver_user_id, approver_generation, approver_revision, approval_receipt_id) in (0,5)
    and (approved_at is null or (approved_at < expires_at and approver_revision ~ '^[0-9a-f]{64}$'))
    and (status in ('cancelled','expired') or (approved_at is null) = (status = 'requested'))
    and (consume_receipt_id is null or approved_at is not null)
    and (consumed_at is null or (consume_receipt_id is not null and consumed_at < expires_at and reconcile_by > consumed_at))`),
  check("effect_accounting", sql`estimated_units >= 0 and max_units > 0 and estimated_units <= max_units
    and max_cost_cents > 0 and max_cost_cents <> 'NaN' and jsonb_typeof(budget_scopes) = 'array'
    and num_nonnulls(consumed_at, invocation_id, reconcile_by) in (0,3)
    and (consumed_at is null) = (settlement = 'none')
    and ((status in ('requested','approved','cancelled','expired') and settlement = 'none' and charged_units is null)
      or (status in ('running','unknown') and settlement = 'held' and charged_units is null)
      or (status = 'failed' and settlement = 'released' and charged_units is not null and charged_units = 0)
      or (status = 'succeeded' and settlement in ('settled','reversed') and charged_units is not null
        and charged_units between 0 and max_units and input_tokens is not null and output_tokens is not null))`),
  check("effect_review", sql`(status = 'succeeded') = (candidate is not null)
    and num_nonnulls(decision, reviewed_at, reviewer_user_id, review_receipt_id) in (0,4)
    and (decision is null or (decision in ('verify','return') and candidate is not null))`),
]).enableRLS();

export const executionAllocations = metering.table("allocations", {
  companyId: company(), effectId: uuid("effect_id").notNull(), batchId: uuid("batch_id").notNull(),
  heldUnits: units("held_units").notNull(), spentUnits: units("spent_units").notNull().default(sql`0`),
  releasedUnits: units("released_units").notNull().default(sql`0`), reversedUnits: units("reversed_units").notNull().default(sql`0`),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.effectId, t.batchId] }),
  foreignKey({ name: "allocation_effect_fk", columns: [t.companyId, t.effectId], foreignColumns: [executionEffects.companyId, executionEffects.id] }),
  foreignKey({ name: "allocation_batch_fk", columns: [t.companyId, t.batchId], foreignColumns: [executionBatches.companyId, executionBatches.id] }),
  check("allocation_balanced", sql`held_units > 0 and spent_units >= 0 and released_units >= 0
    and reversed_units between 0 and spent_units and spent_units + released_units in (0,held_units)`),
]).enableRLS();

export const executionLedger = metering.table("ledger", {
  ...identity(), batchId: uuid("batch_id").notNull(), effectId: uuid("effect_id"), invocationId: uuid("invocation_id"),
  receiptId: uuid("receipt_id"), operationId: uuid("operation_id"), originalId: uuid("original_id"),
  businessKey: text("business_key").notNull(), kind: text("kind").$type<ExecutionLedgerKind>().notNull(),
  units: units("units").notNull(),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  unique("ledger_business_uq").on(t.companyId, t.batchId, t.businessKey, t.kind),
  unique("ledger_batch_entry_uq").on(t.companyId, t.batchId, t.id),
  unique("ledger_operation_uq").on(t.companyId, t.operationId),
  foreignKey({ name: "ledger_batch_fk", columns: [t.companyId, t.batchId], foreignColumns: [executionBatches.companyId, executionBatches.id] }),
  foreignKey({ name: "ledger_original_fk", columns: [t.companyId, t.batchId, t.originalId], foreignColumns: [t.companyId, t.batchId, t.id] }),
  foreignKey({ name: "ledger_allocation_fk", columns: [t.companyId, t.effectId, t.batchId],
    foreignColumns: [executionAllocations.companyId, executionAllocations.effectId, executionAllocations.batchId] }),
  foreignKey({ name: "ledger_call_fk", columns: [t.companyId, t.effectId, t.invocationId],
    foreignColumns: [executionEffects.companyId, executionEffects.id, executionEffects.invocationId] }),
  foreignKey({ name: "ledger_receipt_fk", columns: [t.companyId, t.receiptId],
    foreignColumns: [executionReceipts.companyId, executionReceipts.id] }),
  foreignKey({ name: "ledger_operation_fk", columns: [t.companyId, t.operationId],
    foreignColumns: [executionOperations.companyId, executionOperations.id] }),
  index("ledger_history_idx").on(t.companyId, t.createdAt, t.id),
  check("ledger_movement", sql`units > 0 and kind in ('grant','hold','settle','release','expire','reverse')
    and (kind = 'grant') = (original_id is null) and (kind in ('grant','reverse')) = (operation_id is not null)
    and num_nonnulls(effect_id, invocation_id, receipt_id) in (0,3)
    and (kind = 'expire' or (kind = 'grant') = (effect_id is null))`),
]).enableRLS();
