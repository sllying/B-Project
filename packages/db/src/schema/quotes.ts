import type {
  QuoteCommand,
  QuoteDecision,
  QuoteEvidence,
  QuoteGrant,
  QuoteLine,
  QuoteLineStatus,
  QuotePermission,
  QuoteRequirement,
} from "@paperclipai/shared";
import { sql } from "drizzle-orm";
import {
  bigint, boolean, check, foreignKey, index, integer, jsonb, pgSchema, pgTable, primaryKey, text, timestamp, unique, uniqueIndex, uuid,
} from "drizzle-orm/pg-core";
import { issues } from "./issues.js";

const time = (name: string) => timestamp(name, { withTimezone: true });
const company = () => uuid("company_id").notNull();
const quote = () => uuid("quote_id").notNull();
const evidence = (name: string) => jsonb(name).$type<QuoteEvidence>().notNull();

export const quotes = pgTable("quotes", {
  companyId: company(),
  id: uuid("id").defaultRandom().notNull(),
  issueId: uuid("issue_id").notNull(),
  customer: text("customer").notNull(),
  status: text("status").$type<"open" | "finalized">().notNull().default("open"),
  version: integer("version").notNull().default(1),
  createdByUserId: text("created_by_user_id").notNull(),
  // The binding trigger replaces the default with the verified creator's generation.
  creatorGeneration: uuid("creator_generation").notNull().defaultRandom(),
  finalizedAt: time("finalized_at"),
  finalizedByUserId: text("finalized_by_user_id"),
  createdAt: time("created_at").notNull().defaultNow(),
  updatedAt: time("updated_at").notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  unique("quotes_company_issue_uq").on(t.companyId, t.issueId),
  foreignKey({
    name: "quotes_company_issue_fk",
    columns: [t.companyId, t.issueId],
    foreignColumns: [issues.companyId, issues.id],
  }).onDelete("restrict"),
  index("quotes_company_updated_idx").on(t.companyId, t.updatedAt),
  check("quotes_version_check", sql`${t.version} > 0`),
  check("quotes_status_check", sql`
    (${t.status} = 'open' and ${t.finalizedAt} is null and ${t.finalizedByUserId} is null) or
    (${t.status} = 'finalized' and ${t.finalizedAt} is not null and ${t.finalizedByUserId} is not null)
  `),
]);

export const quoteLines = pgTable("quote_lines", {
  companyId: company(),
  quoteId: quote(),
  id: uuid("id").defaultRandom().notNull(),
  lineNo: integer("line_no").notNull(),
  source: evidence("source"),
  sku: text("sku").notNull(),
  quantity: integer("quantity"),
  unit: text("unit").notNull(),
  version: integer("version").notNull().default(1),
  status: text("status").$type<QuoteLineStatus>().notNull().default("pending"),
  firstDecision: text("first_decision").$type<QuoteDecision>(),
  decision: text("decision").$type<QuoteDecision>(),
  reason: text("reason"),
  correction: text("correction"),
  requirement: text("requirement").$type<QuoteRequirement>(),
  responderUserId: text("responder_user_id"),
  supplement: jsonb("supplement").$type<NonNullable<QuoteLine["supplement"]>>(),
  // A decision advances version but retains the priced revision. Reopening clears both fields.
  pricingVersion: integer("pricing_version"),
  pricingValidUntil: time("pricing_valid_until"),
  updatedAt: time("updated_at").notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.quoteId, t.id] }),
  unique("quote_lines_number_uq").on(t.companyId, t.quoteId, t.lineNo),
  foreignKey({
    name: "quote_lines_quote_fk",
    columns: [t.companyId, t.quoteId],
    foreignColumns: [quotes.companyId, quotes.id],
  }),
  check("quote_lines_input_check", sql`
    ${t.lineNo} > 0 and ${t.version} > 0 and (${t.quantity} is null or ${t.quantity} > 0)
  `),
  check("quote_lines_status_check", sql`
    ${t.status} in ('pending', 'priced', 'accepted', 'corrected', 'returned', 'requested')
  `),
  check("quote_lines_price_check", sql`
    (${t.pricingVersion} is null) = (${t.pricingValidUntil} is null)
    and (${t.pricingVersion} is not null) = (${t.status} in ('priced','accepted','corrected'))
    and (${t.pricingVersion} is null or (${t.quantity} is not null and ${t.pricingVersion} between 1 and ${t.version}))
  `),
]);

export const quoteGrants = pgTable("quote_grants", {
  companyId: company(),
  quoteId: quote(),
  userId: text("user_id").notNull(),
  // A revoked grant remains present to suppress the creator's implicit read.
  membershipGeneration: uuid("membership_generation"),
  permissions: text("permissions").array().$type<QuotePermission[]>().notNull(),
  expiresAt: time("expires_at"),
  grantedByUserId: text("granted_by_user_id").notNull(),
  updatedAt: time("updated_at").notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.quoteId, t.userId] }),
  foreignKey({
    name: "quote_grants_quote_fk",
    columns: [t.companyId, t.quoteId],
    foreignColumns: [quotes.companyId, quotes.id],
  }),
  index("quote_grants_user_idx").on(t.companyId, t.userId),
  check("quote_grants_permissions_check", sql`
    ${t.permissions} <@ array['read','price','decide','supplement','quantity','export','finalize']::text[]
    and ((cardinality(${t.permissions}) = 0 and ${t.membershipGeneration} is null) or
      (${t.permissions} @> array['read']::text[] and ${t.expiresAt} is not null and ${t.membershipGeneration} is not null))
  `),
]);

// Only a digest and immutable receipt metadata, never a request/response containing terms.
export const quoteCommandReceipts = pgTable("quote_command_receipts", {
  companyId: company(),
  quoteId: quote(),
  id: uuid("id").defaultRandom().notNull(),
  actorUserId: text("actor_user_id").notNull(),
  idempotencyKey: text("idempotency_key").notNull(),
  requestHash: text("request_hash").notNull(),
  action: text("action").$type<QuoteCommand["action"] | "create" | "export">().notNull(),
  quoteVersion: integer("quote_version").notNull(),
  grant: jsonb("grant").$type<QuoteGrant>(),
  createdAt: time("created_at").notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.quoteId, t.id] }),
  unique("quote_command_receipts_actor_key_uq").on(t.companyId, t.actorUserId, t.idempotencyKey),
  // Exports append an audit event for the visible revision without advancing it.
  uniqueIndex("quote_command_receipts_version_uq")
    .on(t.companyId, t.quoteId, t.quoteVersion)
    .where(sql`${t.action} <> 'export'`),
  check("quote_command_receipts_action_check", sql`
    ${t.quoteVersion} > 0 and ${t.action} in ('create','price','decide','supplement','quantity','grant','finalize','export')
  `),
  foreignKey({
    name: "quote_command_receipts_quote_fk",
    columns: [t.companyId, t.quoteId],
    foreignColumns: [quotes.companyId, quotes.id],
  }),
]);

export const quoteLineHistory = pgTable("quote_line_history", {
  companyId: company(),
  quoteId: quote(),
  lineId: uuid("line_id").notNull(),
  lineVersion: integer("line_version").notNull(),
  receiptId: uuid("receipt_id").notNull(),
  snapshot: jsonb("snapshot").$type<Omit<QuoteLine, "pricing">>().notNull(),
  evidence: jsonb("evidence").$type<QuoteEvidence>(),
  reason: text("reason"),
  createdAt: time("created_at").notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.quoteId, t.lineId, t.lineVersion] }),
  foreignKey({
    name: "quote_line_history_line_fk",
    columns: [t.companyId, t.quoteId, t.lineId],
    foreignColumns: [quoteLines.companyId, quoteLines.quoteId, quoteLines.id],
  }),
  foreignKey({
    name: "quote_line_history_receipt_fk",
    columns: [t.companyId, t.quoteId, t.receiptId],
    foreignColumns: [quoteCommandReceipts.companyId, quoteCommandReceipts.quoteId, quoteCommandReceipts.id],
  }),
  check("quote_line_history_no_pricing", sql`
    jsonb_typeof(${t.snapshot}) = 'object' and not (${t.snapshot} ?| array[
      'pricing','baseCents','packagingCents','freightCents','previousUnitCents','landedUnitCents',
      'basis','tierEvidence','freightEvidence','minimumQuantity','comparable'
    ])
  `),
]);

export const restricted = pgSchema("restricted");
const amount = (name: string) => bigint(name, { mode: "number" });

// Append one immutable row per priced revision. FORCE RLS and role grants are migration-owned.
export const quoteTerms = restricted.table("quote_terms", {
  companyId: company(),
  quoteId: quote(),
  lineId: uuid("line_id").notNull(),
  lineVersion: integer("line_version").notNull(),
  pricedByUserId: text("priced_by_user_id").notNull(),
  quantity: integer("quantity").notNull(),
  minimumQuantity: integer("minimum_quantity").notNull(),
  baseCents: amount("base_cents").notNull(),
  packagingCents: amount("packaging_cents").notNull(),
  freightCents: amount("freight_cents").notNull(),
  previousUnitCents: amount("previous_unit_cents"),
  landedUnitCents: amount("landed_unit_cents").notNull(),
  basis: text("basis").notNull(),
  comparable: boolean("comparable").notNull(),
  evidence: evidence("evidence"),
  tierEvidence: evidence("tier_evidence"),
  freightEvidence: evidence("freight_evidence"),
  validUntil: time("valid_until").notNull(),
  createdAt: time("created_at").notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.quoteId, t.lineId, t.lineVersion] }),
  foreignKey({
    name: "quote_terms_line_fk",
    columns: [t.companyId, t.quoteId, t.lineId],
    foreignColumns: [quoteLines.companyId, quoteLines.quoteId, quoteLines.id],
  }),
  check("quote_terms_quantity_check", sql`
    ${t.lineVersion} > 0 and ${t.comparable} and ${t.quantity} >= ${t.minimumQuantity} and ${t.minimumQuantity} > 0
  `),
  check("quote_terms_amount_check", sql`
    ${t.baseCents} between 1 and 1000000000000 and ${t.packagingCents} between 0 and 1000000000000
    and ${t.freightCents} between 0 and 1000000000000
    and (${t.previousUnitCents} is null or ${t.previousUnitCents} between 0 and 1000000000000)
    and ${t.landedUnitCents} = ${t.baseCents} + ${t.packagingCents} + (${t.freightCents} + ${t.quantity} / 2) / ${t.quantity}
  `),
]).enableRLS();
