import type { AssistantArtifact, AssistantHandoffCommand, AssistantSelection } from "@paperclipai/shared";
import { sql } from "drizzle-orm";
import {
  check, foreignKey, index, integer, jsonb, pgSchema, primaryKey, text, timestamp, unique, uuid,
} from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { coordinationCards } from "./coordination.js";

// 0527 forces RLS and limits candidate reads to a live, versioned accessor.
// No native work product, file, model execution or payment is created.
export const assistantHandoffSchema = pgSchema("assistant_handoffs");
const time = (name: string) => timestamp(name, { withTimezone: true });
const identity = () => ({
  companyId: uuid("company_id").notNull().references(() => companies.id),
  id: uuid("id").defaultRandom().notNull(),
  createdAt: time("created_at").notNull().default(sql`clock_timestamp()`),
  sessionId: text("session_id").notNull(), // Better Auth row id, never a token
  membershipGeneration: uuid("membership_generation").notNull(),
});

type Status = "pending" | "imported" | "confirmed" | "rejected" | "revoked";
export const assistantHandoffs = assistantHandoffSchema.table("handoffs", {
  ...identity(),
  userId: text("user_id").notNull(),
  viewerRevision: text("viewer_revision").notNull(),
  issueId: uuid("issue_id").notNull(),
  cardVersion: integer("card_version").notNull(),
  delegationId: uuid("delegation_id").notNull(),
  selection: jsonb("selection").$type<AssistantSelection>().notNull(),
  packageDigest: text("package_digest").notNull(),
  expiresAt: time("expires_at").notNull(),
  version: integer("version").notNull().default(1),
  status: text("status").$type<Status>().notNull().default("pending"),
  artifact: jsonb("artifact").$type<AssistantArtifact>(),
  artifactDigest: text("artifact_digest"),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  foreignKey({ name: "assistant_card_fk", columns: [t.companyId, t.issueId],
    foreignColumns: [coordinationCards.companyId, coordinationCards.issueId] }),
  unique("assistant_delegation").on(t.companyId, t.delegationId),
  index("assistant_session").on(t.companyId, t.userId, t.sessionId, t.createdAt),
  index("assistant_pending").on(t.companyId, t.issueId, t.userId, t.expiresAt)
    .where(sql`${t.status} in ('pending','imported')`),
  check("assistant_scope", sql`
    ${t.cardVersion} > 0 and ${t.viewerRevision} ~ '^[0-9a-f]{64}$' and ${t.packageDigest} ~ '^[0-9a-f]{64}$'
    and ${t.delegationId}::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    and ${t.delegationId} not in (${t.id}, ${t.companyId}, ${t.issueId}, ${t.membershipGeneration})
    and isfinite(${t.createdAt}) and ${t.expiresAt} > ${t.createdAt}
    and ${t.expiresAt} <= ${t.createdAt} + interval '60 minutes'`),
  check("assistant_selection", sql`(
    ${t.selection} - array['template','checks'] = '{}'::jsonb
    and jsonb_typeof(${t.selection}->'checks') = 'array'
    and jsonb_array_length(${t.selection}->'checks') between 1 and 3
    and ((${t.selection}->>'template' = 'csv_import'
        and ${t.selection}->'checks' <@ '["headers","rows","formulas"]'::jsonb)
      or (${t.selection}->>'template' = 'purchase_arrival'
        and ${t.selection}->'checks' <@ '["batches","quantities","inspection"]'::jsonb))
    and ${t.selection}#>>'{checks,0}' is distinct from ${t.selection}#>>'{checks,1}'
    and ${t.selection}#>>'{checks,0}' is distinct from ${t.selection}#>>'{checks,2}'
    and (jsonb_array_length(${t.selection}->'checks') < 3 or ${t.selection}#>>'{checks,1}' <> ${t.selection}#>>'{checks,2}')
  ) is true`),
  check("assistant_state", sql`
    ((${t.status} = 'pending' and ${t.version} = 1)
      or (${t.status} = 'imported' and ${t.version} = 2)
      or (${t.status} in ('confirmed','rejected') and ${t.version} = 3)
      or (${t.status} = 'revoked' and ${t.version} between 2 and 4))
    and (${t.artifact} is not null) = (${t.status} in ('imported','confirmed'))
    and (${t.artifactDigest} is not null) = (${t.status} in ('imported','confirmed','rejected') or ${t.version} >= 3)
    and (${t.artifactDigest} is null or ${t.artifactDigest} ~ '^[0-9a-f]{64}$')`),
  check("assistant_candidate", sql`${t.artifact} is null or (
    ${t.artifact} - array['version','delegationId','packageDigest','fileName','content','diff','toolName','toolVersion','evidence'] = '{}'::jsonb
    and ${t.artifact} @> jsonb_build_object('version',1,'delegationId',${t.delegationId},
      'packageDigest',${t.packageDigest},'fileName','candidate.txt')
    and jsonb_typeof(${t.artifact}->'content') = 'string' and octet_length(${t.artifact}->>'content') between 1 and 16384
    and (not (${t.artifact} ? 'diff') or (jsonb_typeof(${t.artifact}->'diff') = 'string'
      and octet_length(${t.artifact}->>'diff') between 1 and 8192))
    and jsonb_typeof(${t.artifact}->'toolName') = 'string' and octet_length(${t.artifact}->>'toolName') between 1 and 64
    and jsonb_typeof(${t.artifact}->'toolVersion') = 'string' and octet_length(${t.artifact}->>'toolVersion') between 1 and 32
    and jsonb_typeof(${t.artifact}->'evidence') = 'array' and jsonb_array_length(${t.artifact}->'evidence') between 1 and 8
  ) is true`),
]).enableRLS();

// The business key remains spent across sessions. A second unique key binds
// exactly one private audit entry to every committed state transition.
export const assistantHandoffReceipts = assistantHandoffSchema.table("receipts", {
  ...identity(),
  actorUserId: text("actor_user_id").notNull(),
  idempotencyKey: text("idempotency_key").notNull(),
  requestHash: text("request_hash").notNull(),
  action: text("action").$type<AssistantHandoffCommand["action"]>().notNull(),
  targetId: uuid("target_id").notNull(),
  version: integer("version").notNull(),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  foreignKey({ name: "assistant_receipt_target_fk", columns: [t.companyId, t.targetId],
    foreignColumns: [assistantHandoffs.companyId, assistantHandoffs.id] }),
  unique("assistant_request_once").on(t.companyId, t.actorUserId, t.idempotencyKey),
  unique("assistant_transition_once").on(t.companyId, t.targetId, t.version),
  check("assistant_receipt_scope", sql`
    ${t.idempotencyKey} ~ '^[0-9a-f]{64}$' and ${t.requestHash} ~ '^[0-9a-f]{64}$'
    and ${t.action} in ('issue','import','confirm','reject','revoke') and ${t.version} between 1 and 4`),
]).enableRLS();
