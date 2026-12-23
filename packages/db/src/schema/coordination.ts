import type {
  CoordinationAction, CoordinationBindingRole, CoordinationDecision, CoordinationDelivery,
  CoordinationFact, CoordinationFollowUp, CoordinationImpact, CoordinationKind, CoordinationProposal,
  CoordinationRequest, CoordinationSpec, CoordinationStatus, CoordinationTakeover, CoordinationWait, QuoteEvidence,
} from "@paperclipai/shared";
import { sql } from "drizzle-orm";
import {
  bigint, check, foreignKey, index, integer, jsonb, pgSchema, primaryKey, text, timestamp,
  unique, uniqueIndex, uuid,
} from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { companies } from "./companies.js";
import { goals } from "./goals.js";
import { issues } from "./issues.js";

// Separate from public (general application grants) and restricted (pricing only).
// Migration 0522 owns FORCE RLS, policies and the native issue completion guard.
export const coordination = pgSchema("coordination");
const time = (name: string) => timestamp(name, { withTimezone: true });
const company = () => uuid("company_id").notNull();
const created = () => time("created_at").notNull().defaultNow();
const identity = () => ({
  companyId: company(), id: uuid("id").defaultRandom().notNull(), createdAt: created(),
});
const record = () => ({
  ...identity(), version: integer("version").notNull().default(1), updatedAt: time("updated_at").notNull().defaultNow(),
});
const generations = () => jsonb("generations").$type<Record<string, string>>().notNull();

export const coordinationBindings = coordination.table("bindings", {
  ...record(),
  userId: text("user_id").notNull(),
  membershipGeneration: uuid("membership_generation").notNull(),
  position: text("position").notNull(),
  role: text("role").$type<CoordinationBindingRole>().notNull(),
  agentId: uuid("agent_id"),
  issueId: uuid("issue_id"),
  grantedByUserId: text("granted_by_user_id").notNull(),
  expiresAt: time("expires_at").notNull(),
  revokedAt: time("revoked_at"),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  foreignKey({ columns: [t.companyId], foreignColumns: [companies.id] }),
  foreignKey({ columns: [t.companyId, t.issueId], foreignColumns: [issues.companyId, issues.id] }),
  foreignKey({ columns: [t.companyId, t.agentId], foreignColumns: [agents.companyId, agents.id] }),
  unique("bindings_agent_uq").on(t.companyId, t.id, t.userId, t.agentId, t.membershipGeneration),
  index("bindings_member_idx").on(t.companyId, t.userId, t.expiresAt),
  check("bindings_role_check", sql`${t.role} in ('primary','backup','owner','supervisor','manage','use','assist')`),
  check("bindings_version_check", sql`${t.version} > 0 and ${t.expiresAt} > ${t.createdAt}`),
]).enableRLS();

export const coordinationNotes = coordination.table("notes", {
  ...record(),
  userId: text("user_id").notNull(),
  membershipGeneration: uuid("membership_generation").notNull(),
  agentId: uuid("agent_id"),
  bindingId: uuid("binding_id"),
  conversationId: uuid("conversation_id").notNull(),
  content: text("content").notNull(),
  remindAt: time("remind_at"),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  foreignKey({ columns: [t.companyId], foreignColumns: [companies.id] }),
  foreignKey({
    name: "notes_agent_binding_fk",
    columns: [t.companyId, t.bindingId, t.userId, t.agentId, t.membershipGeneration],
    foreignColumns: [coordinationBindings.companyId, coordinationBindings.id, coordinationBindings.userId,
      coordinationBindings.agentId, coordinationBindings.membershipGeneration],
  }),
  unique("notes_author_uq").on(t.companyId, t.id, t.userId),
  index("notes_conversation_idx").on(t.companyId, t.userId, t.membershipGeneration, t.agentId, t.conversationId),
  check("notes_identity_check", sql`(${t.bindingId} is null) = (${t.agentId} is null) and ${t.version} = 1`),
]).enableRLS();

export const coordinationCards = coordination.table("cards", {
  ...record(),
  issueId: uuid("issue_id").notNull(),
  goalId: uuid("goal_id").notNull(),
  spec: jsonb("spec").$type<CoordinationSpec>().notNull(),
  generations: generations(),
  status: text("status").$type<CoordinationStatus>().notNull().default("assigned"),
  executorUserId: text("executor_user_id").notNull(),
  claimedAt: time("claimed_at"),
  lastProgressAt: time("last_progress_at"),
  completedAt: time("completed_at"),
  spentBaselineCents: bigint("spent_baseline_cents", { mode: "number" }).notNull().default(0),
  delivery: jsonb("delivery").$type<CoordinationDelivery>(),
  firstDecision: jsonb("first_decision").$type<CoordinationDecision>(),
  decision: jsonb("decision").$type<CoordinationDecision>(),
  wait: jsonb("wait").$type<CoordinationWait>(),
  pausedFrom: text("paused_from").$type<CoordinationStatus>(),
  takeover: jsonb("takeover").$type<CoordinationTakeover>(),
  followUps: jsonb("follow_ups").$type<CoordinationFollowUp[]>().notNull().default([]),
  progressEvidence: jsonb("progress_evidence").$type<QuoteEvidence[]>().notNull().default([]),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  unique("cards_issue_uq").on(t.companyId, t.issueId),
  foreignKey({ columns: [t.companyId, t.issueId], foreignColumns: [issues.companyId, issues.id] }),
  foreignKey({ columns: [t.companyId, t.goalId], foreignColumns: [goals.companyId, goals.id] }),
  index("cards_goal_idx").on(t.companyId, t.goalId),
  check("cards_status_check", sql`${t.version} > 0 and ${t.status} in
    ('assigned','active','waiting','paused','submitted','accepted','completed','archived')`),
  check("cards_completion_check", sql`
    (${t.status} <> 'completed' or ${t.completedAt} is not null)
    and (${t.completedAt} is null or ${t.status} in ('completed','archived'))
  `),
  check("cards_cost_check", sql`
    ${t.spentBaselineCents} between 0 and (${t.spec}->>'budgetCents')::bigint
    and (${t.delivery} is null or
      (${t.delivery}->>'spentCents')::bigint between ${t.spentBaselineCents} and (${t.spec}->>'budgetCents')::bigint)
  `),
  check("cards_delivery_check", sql`
    (${t.status} not in ('submitted','accepted','completed') or ${t.delivery} is not null)
    and (${t.status} not in ('accepted','completed') or
      (${t.firstDecision} is not null and ${t.decision}->>'decision' is not distinct from 'accept'))
  `),
]).enableRLS();

export const coordinationProposals = coordination.table("proposals", {
  ...record(),
  issueId: uuid("issue_id").notNull(),
  goalId: uuid("goal_id").notNull(),
  kind: text("kind").$type<CoordinationKind>().notNull(),
  expectedVersion: integer("expected_version").notNull(),
  issueVersion: bigint("issue_version", { mode: "number" }).notNull(),
  proposerUserId: text("proposer_user_id").notNull(),
  approverUserId: text("approver_user_id").notNull(),
  generations: generations(),
  beforeSpec: jsonb("before_spec").$type<CoordinationSpec>(),
  spec: jsonb("spec").$type<CoordinationSpec>(),
  impact: jsonb("impact").$type<CoordinationImpact>().notNull(),
  digest: text("digest").notNull(),
  reason: text("reason").notNull(),
  expiresAt: time("expires_at").notNull(),
  status: text("status").$type<CoordinationProposal["status"]>().notNull().default("pending"),
  decidedAt: time("decided_at"),
  decisionReason: text("decision_reason"),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  foreignKey({ columns: [t.companyId, t.issueId], foreignColumns: [issues.companyId, issues.id] }),
  foreignKey({ columns: [t.companyId, t.goalId], foreignColumns: [goals.companyId, goals.id] }),
  index("proposals_issue_idx").on(t.companyId, t.issueId, t.status),
  uniqueIndex("proposals_pending_uq").on(t.companyId, t.issueId).where(sql`${t.status} = 'pending'`),
  uniqueIndex("proposals_approved_uq").on(t.companyId, t.issueId, t.expectedVersion).where(sql`${t.status} = 'approved'`),
  check("proposals_frozen_check", sql`
    ${t.kind} in ('create','modify','complete','delete') and ${t.version} > 0 and ${t.issueVersion} >= 0
    and ${t.expectedVersion} >= 0 and (${t.expectedVersion} = 0) = (${t.kind} = 'create')
    and (${t.beforeSpec} is null) = (${t.kind} = 'create') and ${t.digest} ~ '^[0-9a-f]{64}$'
    and (${t.spec} is null) = (${t.kind} in ('complete','delete'))
    and ${t.expiresAt} > ${t.createdAt}
  `),
  check("proposals_status_check", sql`${t.status} in ('pending','approved','returned','expired','superseded')
    and (${t.status} not in ('approved','returned') or
      (${t.decidedAt} is not null and ${t.decidedAt} < ${t.expiresAt} and ${t.decisionReason} is not null))`),
]).enableRLS();

export const coordinationDeliveries = coordination.table("deliveries", {
  ...identity(),
  issueId: uuid("issue_id").notNull(),
  cardVersion: integer("card_version").notNull(),
  actorUserId: text("actor_user_id").notNull(),
  generations: generations(),
  delivery: jsonb("delivery").$type<CoordinationDelivery>(),
  decision: jsonb("decision").$type<CoordinationDecision>(),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  foreignKey({ columns: [t.companyId, t.issueId], foreignColumns: [coordinationCards.companyId, coordinationCards.issueId] }),
  unique("deliveries_card_version_uq").on(t.companyId, t.issueId, t.cardVersion),
  check("deliveries_event_check", sql`${t.cardVersion} > 0 and (${t.delivery} is not null or ${t.decision} is not null)`),
  // No UPDATE or DELETE privileges on this stream.
]).enableRLS();

export const coordinationRequests = coordination.table("requests", {
  ...record(),
  issueId: uuid("issue_id").notNull(),
  issueVersion: bigint("issue_version", { mode: "number" }).notNull(),
  cardVersion: integer("card_version").notNull(),
  kind: text("kind").$type<CoordinationRequest["kind"]>().notNull(),
  requesterUserId: text("requester_user_id").notNull(),
  responderUserId: text("responder_user_id").notNull(),
  generations: generations(),
  lineId: text("line_id"),
  lineVersion: integer("line_version"),
  question: text("question").notNull(),
  answer: text("answer"),
  evidence: jsonb("evidence").$type<QuoteEvidence>(),
  status: text("status").$type<CoordinationRequest["status"]>().notNull().default("pending"),
  answeredAt: time("answered_at"),
  verifiedAt: time("verified_at"),
  resumedAt: time("resumed_at"),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  foreignKey({ columns: [t.companyId, t.issueId], foreignColumns: [coordinationCards.companyId, coordinationCards.issueId] }),
  unique("requests_source_uq").on(t.companyId, t.issueId, t.id, t.lineId, t.lineVersion),
  index("requests_responder_idx").on(t.companyId, t.responderUserId, t.status),
  check("requests_input_check", sql`
    ${t.version} > 0 and ${t.cardVersion} > 0 and ${t.issueVersion} >= 0 and ${t.requesterUserId} <> ${t.responderUserId}
    and ((${t.kind} = 'transfer' and ${t.lineId} is null and ${t.lineVersion} is null
          and ${t.status} in ('pending','accepted','declined','cancelled'))
      or (${t.kind} = 'help' and ${t.lineId} is not null and ${t.lineVersion} is not null and ${t.lineVersion} > 0
          and ${t.status} in ('pending','answered','verified','resumed','cancelled')))
  `),
  check("requests_evidence_check", sql`
    (${t.status} not in ('answered','verified','resumed') or
      (${t.answer} is not null and ${t.evidence} is not null and ${t.answeredAt} is not null))
    and (${t.status} not in ('verified','resumed') or ${t.verifiedAt} is not null)
    and (${t.status} <> 'resumed' or ${t.resumedAt} is not null)
  `),
]).enableRLS();

export const coordinationFacts = coordination.table("facts", {
  ...record(),
  issueId: uuid("issue_id").notNull(),
  cardVersion: integer("card_version").notNull(),
  noteId: uuid("note_id"),
  requestId: uuid("request_id"),
  lineId: text("line_id").notNull(),
  lineVersion: integer("line_version").notNull(),
  authorUserId: text("author_user_id").notNull(),
  generations: generations(),
  fact: text("fact").notNull(),
  audienceUserIds: text("audience_user_ids").array().notNull(),
  status: text("status").$type<CoordinationFact["status"]>().notNull().default("pending"),
  reviewedByUserId: text("reviewed_by_user_id"),
  reviewedAt: time("reviewed_at"),
  reason: text("reason"),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  foreignKey({ columns: [t.companyId, t.issueId], foreignColumns: [coordinationCards.companyId, coordinationCards.issueId] }),
  foreignKey({
    name: "facts_note_author_fk", columns: [t.companyId, t.noteId, t.authorUserId],
    foreignColumns: [coordinationNotes.companyId, coordinationNotes.id, coordinationNotes.userId],
  }),
  foreignKey({
    name: "facts_request_source_fk", columns: [t.companyId, t.issueId, t.requestId, t.lineId, t.lineVersion],
    foreignColumns: [coordinationRequests.companyId, coordinationRequests.issueId, coordinationRequests.id,
      coordinationRequests.lineId, coordinationRequests.lineVersion],
  }),
  index("facts_issue_idx").on(t.companyId, t.issueId, t.status),
  check("facts_source_check", sql`
    ${t.version} > 0 and ${t.cardVersion} > 0 and ${t.lineVersion} > 0
    and (${t.noteId} is null) <> (${t.requestId} is null) and cardinality(${t.audienceUserIds}) > 0
  `),
  check("facts_review_check", sql`
    (${t.status} = 'pending' and ${t.reviewedByUserId} is null and ${t.reviewedAt} is null and ${t.reason} is null)
    or (${t.status} in ('verified','returned') and ${t.reviewedByUserId} is not null
      and ${t.reviewedAt} is not null and ${t.reason} is not null)
  `),
]).enableRLS();

// One body-free immutable record per committed human command. Never key by
// generation alone: a rejoining user must not execute a prior command again.
export const coordinationReceipts = coordination.table("receipts", {
  ...identity(),
  actorUserId: text("actor_user_id").notNull(),
  membershipGeneration: uuid("membership_generation").notNull(),
  idempotencyKey: text("idempotency_key").notNull(),
  requestHash: text("request_hash").notNull(),
  action: text("action").$type<CoordinationAction>().notNull(),
  targetId: uuid("target_id").notNull(),
  version: integer("version").notNull(),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  foreignKey({ columns: [t.companyId], foreignColumns: [companies.id] }),
  unique("receipts_command_uq").on(t.companyId, t.actorUserId, t.idempotencyKey),
  check("receipts_command_check", sql`
    ${t.version} > 0 and ${t.requestHash} ~ '^[0-9a-f]{64}$' and ${t.idempotencyKey} ~ '^[A-Za-z0-9._:-]{1,128}$'
    and ${t.action} in ('bind','revokeBinding','addNote','proposeFact','reviewFact','propose','decideProposal',
      'claim','transfer','acceptTransfer','declineTransfer','ask','answer','verify','resumeHelp','wait',
      'resumeWait','followUp','takeover','resume','submit','review')
  `),
]).enableRLS();
