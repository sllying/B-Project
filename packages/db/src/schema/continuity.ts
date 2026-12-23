import { sql } from "drizzle-orm";
import { check, foreignKey, pgSchema, primaryKey, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { executionSubscriptions } from "./execution.js";

// Operator receipts only. The app gets a policy projection, never these rows.
// 0529 enforces the real login, company scope, current identities and DB clock.
export const continuity = pgSchema("continuity");
const time = (name: string) => timestamp(name, { withTimezone: true }).notNull();
const approval = () => ({
  operationId: uuid("operation_id").notNull(),
  issuerUserId: text("issuer_user_id").notNull(),
  issuerRoleId: uuid("issuer_role_id").notNull(),
  ownerUserId: text("owner_user_id").notNull(),
  ownerGeneration: uuid("owner_generation").notNull(),
  evidenceHash: text("evidence_hash").notNull(),
  ownerApprovalHash: text("owner_approval_hash").notNull(),
  approvedHash: text("approved_hash").notNull(),
  payloadHash: text("payload_hash").notNull(),
  issuedAt: time("issued_at"),
  expiresAt: time("expires_at"),
  createdAt: time("created_at").default(sql`clock_timestamp()`),
});
const proof = sql`issuer_user_id <> owner_user_id and evidence_hash <> owner_approval_hash
  and evidence_hash ~ '^[0-9a-f]{64}$' and owner_approval_hash ~ '^[0-9a-f]{64}$'
  and approved_hash ~ '^[0-9a-f]{64}$' and payload_hash ~ '^[0-9a-f]{64}$'
  and issued_at >= timestamptz '0001-01-01 00:00:00+00'
  and issued_at <= created_at and created_at < expires_at
  and expires_at < timestamptz '10000-01-01 00:00:00+00'`;

export const continuityClosures = continuity.table("closures", {
  companyId: uuid("company_id").primaryKey().references(() => companies.id),
  ...approval(),
  subscriptionId: uuid("subscription_id").notNull(),
  effectiveAt: time("effective_at"),
  readOnlyUntil: time("read_only_until"),
  retainUntil: time("retain_until"),
  backupRotateAt: time("backup_rotate_at"),
  pointsPolicy: text("points_policy").$type<"manual_review">().notNull(),
}, (t) => [
  foreignKey({ name: "closure_subscription", columns: [t.companyId, t.subscriptionId],
    foreignColumns: [executionSubscriptions.companyId, executionSubscriptions.id] }),
  check("closure_proof", proof),
  check("closure_policy", sql`points_policy = 'manual_review'
    and effective_at >= timestamptz '0001-01-01 00:00:00+00'
    and effective_at <= created_at and created_at < read_only_until
    and read_only_until <= retain_until and retain_until <= backup_rotate_at
    and backup_rotate_at < timestamptz '10000-01-01 00:00:00+00'`),
]).enableRLS();

// One-way loss of access during the read-only period. A receipt and its
// membership transition must commit together, with the old generation pinned.
export const continuitySuspensions = continuity.table("suspensions", {
  companyId: uuid("company_id").notNull().references(() => continuityClosures.companyId),
  ...approval(),
  targetUserId: text("target_user_id").notNull(),
  targetGeneration: uuid("target_generation").notNull(),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.operationId] }),
  unique("suspension_evidence").on(t.companyId, t.evidenceHash),
  unique("suspension_approval").on(t.companyId, t.ownerApprovalHash),
  unique("suspension_target").on(t.companyId, t.targetUserId, t.targetGeneration),
  check("suspension_proof", proof),
  check("suspension_target_distinct", sql`target_user_id not in (issuer_user_id, owner_user_id, 'local-board')`),
]).enableRLS();
