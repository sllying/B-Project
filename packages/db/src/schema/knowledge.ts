import { sql } from "drizzle-orm";
import {
  check, foreignKey, index, integer, pgSchema, primaryKey, text, timestamp, unique, uuid,
} from "drizzle-orm/pg-core";
import { quoteLineHistory, quotes } from "./quotes.js";

// Private to the authenticated manual workflow. 0528 owns FORCE RLS, column
// grants, publication, the database clock and the deferred receipt checks.
export const knowledge = pgSchema("knowledge");
const time = (name: string) => timestamp(name, { precision: 3, withTimezone: true });
const stamp = (name: string) => time(name).notNull().default(sql`clock_timestamp()`);
const identity = () => ({
  companyId: uuid("company_id").notNull(),
  id: uuid("id").defaultRandom().notNull(),
  quoteId: uuid("quote_id").notNull(),
});
const actor = () => ({
  actorUserId: text("actor_user_id").notNull(),
  actorGeneration: uuid("actor_generation").notNull(),
});
const source = () => ({
  ...identity(),
  lineId: uuid("line_id").notNull(),
  lineVersion: integer("line_version").notNull(),
  evidenceVersionDigest: text("evidence_version_digest").notNull(),
  evidenceDigest: text("evidence_digest").notNull(),
});
const signed = [quoteLineHistory.companyId, quoteLineHistory.quoteId, quoteLineHistory.lineId, quoteLineHistory.lineVersion] as const;
const sourceCheck = sql`line_version > 0 and evidence_version_digest ~ '^[0-9a-f]{64}$' and evidence_digest ~ '^[0-9a-f]{64}$'`;
const rule = () => ({
  product: text("product").notNull(),
  unit: text("unit").notNull(),
  customerDigest: text("customer_digest"),
  minQuantity: integer("min_quantity").notNull(),
  maxQuantity: integer("max_quantity").notNull(),
  outcome: text("outcome").$type<"allow" | "hold">().notNull(),
  effectiveFrom: time("effective_from").notNull(),
  effectiveUntil: time("effective_until"),
  supersedesVersionId: uuid("supersedes_version_id"),
});
const ruleCheck = sql`
  length(product) between 1 and 256 and length(unit) between 1 and 256
  and (customer_digest is null or customer_digest ~ '^[0-9a-f]{64}$')
  and min_quantity > 0 and max_quantity >= min_quantity
  and outcome in ('allow','hold') and supersedes_version_id is distinct from id
  and effective_from >= timestamptz '0001-01-01 00:00:00+00'
  and effective_from < timestamptz '10000-01-01 00:00:00+00'
  and (effective_until is null or (effective_until > effective_from and effective_until < timestamptz '10000-01-01 00:00:00+00'))`;

// One row owns the single pending -> terminal transition. Approval copies the
// frozen rule into versions using the same id. No mutable rule body or raw source.
export const knowledgeCandidates = knowledge.table("candidates", {
  ...source(),
  ...rule(),
  proposerUserId: text("proposer_user_id").notNull(),
  proposerGeneration: uuid("proposer_generation").notNull(),
  createdAt: stamp("created_at"),
  status: text("status").$type<"pending" | "approved" | "rejected" | "withdrawn">().notNull().default("pending"),
  version: integer("version").notNull().default(1),
  decidedByUserId: text("decided_by_user_id"),
  decidedGeneration: uuid("decided_generation"),
  decidedAt: time("decided_at"),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  foreignKey({ name: "knowledge_candidate_source", columns: [t.companyId, t.quoteId, t.lineId, t.lineVersion],
    foreignColumns: [...signed] }),
  index("knowledge_candidates_quote").on(t.companyId, t.quoteId, t.createdAt, t.id),
  check("knowledge_candidate_evidence", sourceCheck),
  check("knowledge_candidate_rule", ruleCheck),
  check("knowledge_candidate_state", sql`
    (status = 'pending' and version = 1 and decided_by_user_id is null and decided_generation is null and decided_at is null)
    or (version = 2 and decided_by_user_id is not null and decided_generation is not null
      and decided_at is not null and decided_at >= created_at and
      ((status in ('approved','rejected') and decided_by_user_id <> proposer_user_id)
       or (status = 'withdrawn' and decided_by_user_id = proposer_user_id and decided_generation = proposer_generation)))`),
]).enableRLS();

// One recognition interval per immutable publication. Different publications
// may overlap, including at the same authority and on the same effective dates.
export const knowledgeVersions = knowledge.table("versions", {
  companyId: uuid("company_id").notNull(),
  id: uuid("id").notNull(),
  ruleType: text("rule_type").$type<"purchase_commitment">().notNull().default("purchase_commitment"),
  domain: text("domain").$type<"procurement">().notNull().default("procurement"),
  authority: integer("authority").$type<2>().notNull().default(2),
  ...rule(),
  knownFrom: time("known_from").notNull(),
  knownUntil: time("known_until"),
  revokedByUserId: text("revoked_by_user_id"),
  revokedGeneration: uuid("revoked_generation"),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  foreignKey({ name: "knowledge_publication", columns: [t.companyId, t.id],
    foreignColumns: [knowledgeCandidates.companyId, knowledgeCandidates.id] }),
  foreignKey({ name: "knowledge_replacement", columns: [t.companyId, t.supersedesVersionId],
    foreignColumns: [t.companyId, t.id] }),
  index("knowledge_active_graph").on(t.companyId, t.ruleType, t.knownUntil, t.effectiveFrom),
  index("knowledge_published").on(t.companyId, t.knownFrom),
  index("knowledge_revoked").on(t.companyId, t.knownUntil),
  check("knowledge_version_rule", ruleCheck),
  check("knowledge_version_type", sql`rule_type = 'purchase_commitment' and domain = 'procurement' and authority = 2`),
  check("knowledge_recognition", sql`
    isfinite(known_from) and ((known_until is null and revoked_by_user_id is null and revoked_generation is null)
      or (known_until is not null and isfinite(known_until) and known_until > known_from
        and revoked_by_user_id is not null and revoked_generation is not null))`),
]).enableRLS();

// Internal, positive checks only. The trigger validates the exact sorted
// winning set at insertion. A late rule never rewrites an earlier decision.
export const knowledgeDecisions = knowledge.table("decisions", {
  ...source(),
  ...actor(),
  previewDigest: text("preview_digest").notNull(),
  previewedAt: time("previewed_at").notNull(),
  versionIds: uuid("version_ids").array().notNull(),
  effectiveAt: stamp("effective_at"),
  knownAt: stamp("known_at"),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  foreignKey({ name: "knowledge_decision_source", columns: [t.companyId, t.quoteId, t.lineId, t.lineVersion],
    foreignColumns: [...signed] }),
  unique("knowledge_preview_once").on(t.companyId, t.previewDigest),
  index("knowledge_decision_history").on(t.companyId, t.quoteId, t.lineId, t.knownAt),
  index("knowledge_decision_clock").on(t.companyId, t.knownAt),
  check("knowledge_decision_evidence", sourceCheck),
  check("knowledge_positive_check", sql`
    preview_digest ~ '^[0-9a-f]{64}$' and cardinality(version_ids) between 1 and 1024
    and array_ndims(version_ids) = 1 and array_position(version_ids, null) is null
    and effective_at = known_at and isfinite(known_at)
    and previewed_at <= known_at and known_at < previewed_at + interval '5 minutes'`),
]).enableRLS();

export const knowledgeReceipts = knowledge.table("receipts", {
  ...identity(),
  ...actor(),
  // Supplied by the trigger. A key stays spent across sessions and generations.
  sessionDigest: text("session_digest").notNull().default(""),
  idempotencyKey: text("idempotency_key").notNull(),
  requestHash: text("request_hash").notNull(),
  action: text("action").$type<"propose" | "approve" | "reject" | "withdraw" | "revoke" | "confirm">().notNull(),
  targetId: uuid("target_id").notNull(),
  version: integer("version").notNull(),
  createdAt: stamp("created_at"),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  foreignKey({ name: "knowledge_receipt_quote", columns: [t.companyId, t.quoteId], foreignColumns: [quotes.companyId, quotes.id] }),
  unique("knowledge_request_once").on(t.companyId, t.actorUserId, t.idempotencyKey),
  unique("knowledge_transition_once").on(t.companyId, t.targetId, t.version),
  check("knowledge_receipt_scope", sql`
    session_digest ~ '^[0-9a-f]{64}$' and idempotency_key ~ '^[0-9a-f]{64}$' and request_hash ~ '^[0-9a-f]{64}$'
    and ((version = 1 and action in ('propose','confirm'))
      or (version = 2 and action in ('approve','reject','withdraw')) or (version = 3 and action = 'revoke'))`),
]).enableRLS();
