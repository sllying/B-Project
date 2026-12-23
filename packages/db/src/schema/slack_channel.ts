import type { SlackChannelCommand, SlackChannelGroup } from "@paperclipai/shared";
import { sql } from "drizzle-orm";
import {
  check, foreignKey, index, integer, pgSchema, primaryKey, text, timestamp, unique, uniqueIndex, uuid,
} from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

// Native chat endpoints require an agent. These grants have exactly one target,
// the company's board. Migration 0525 owns FORCE RLS and the signed intake.
export const channels = pgSchema("channels");
const time = (name: string) => timestamp(name, { withTimezone: true });
const companyId = () => uuid("company_id").notNull().references(() => companies.id);
const identity = () => ({
  companyId: companyId(), id: uuid("id").defaultRandom().notNull(), createdAt: time("created_at").defaultNow().notNull(),
});
const grant = () => ({
  ...identity(), version: integer("version").notNull().default(1),
  grantedByUserId: text("granted_by_user_id").notNull(),
  grantedByGeneration: uuid("granted_by_generation").notNull(),
  expiresAt: time("expires_at").notNull(), revokedAt: time("revoked_at"),
});

export const slackChannelGroups = channels.table("slack_groups", {
  ...grant(),
  installationRevision: text("installation_revision").notNull(),
  channelHash: text("channel_hash").notNull(),
  channelHint: text("channel_hint").notNull(),
  direction: text("direction").$type<SlackChannelGroup["direction"]>().notNull(),
  messageType: text("message_type").$type<SlackChannelGroup["messageType"]>().notNull(),
  hourlyLimit: integer("hourly_limit").notNull(),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  uniqueIndex("slack_group_active").on(t.companyId, t.channelHash).where(sql`${t.revokedAt} is null`),
  check("slack_group_scope", sql`
    ${t.installationRevision} ~ '^[0-9a-f]{64}$' and ${t.channelHash} ~ '^[0-9a-f]{64}$'
    and ${t.channelHint} ~ '^[*]{3}[A-Z0-9]{4}$' and ${t.hourlyLimit} between 1 and 120
    and ${t.direction} = 'inbound_ephemeral' and ${t.messageType} = 'slash_command'
    and ${t.version} > 0 and ${t.expiresAt} > ${t.createdAt} and isfinite(${t.expiresAt})`),
]).enableRLS();

export const slackChannelBindings = channels.table("slack_bindings", {
  ...grant(),
  groupId: uuid("group_id").notNull(),
  userId: text("user_id").notNull(),
  membershipGeneration: uuid("membership_generation").notNull(),
  userHash: text("user_hash").notNull(), userHint: text("user_hint").notNull(),
  nonceHash: text("nonce_hash"), nonceExpiresAt: time("nonce_expires_at"),
  boundAt: time("bound_at"), lastReceivedAt: time("last_received_at"),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  foreignKey({ name: "slack_binding_group", columns: [t.companyId, t.groupId],
    foreignColumns: [slackChannelGroups.companyId, slackChannelGroups.id] }),
  uniqueIndex("slack_internal_member").on(t.companyId, t.groupId, t.userId).where(sql`${t.revokedAt} is null`),
  uniqueIndex("slack_external_member").on(t.companyId, t.groupId, t.userHash).where(sql`${t.revokedAt} is null`),
  index("slack_member_grants").on(t.companyId, t.userId, t.membershipGeneration, t.groupId),
  check("slack_member_scope", sql`
    ${t.userHash} ~ '^[0-9a-f]{64}$' and ${t.userHint} ~ '^[*]{3}[A-Z0-9]{4}$'
    and ${t.version} > 0 and ${t.expiresAt} > ${t.createdAt} and isfinite(${t.expiresAt})
    and (${t.boundAt} is null) = (${t.lastReceivedAt} is null)
    and (${t.nonceHash} is null) = (${t.nonceExpiresAt} is null)
    and (${t.nonceHash} is null or (${t.nonceHash} ~ '^[0-9a-f]{64}$' and ${t.boundAt} is null
      and ${t.revokedAt} is null and ${t.nonceExpiresAt} <= ${t.expiresAt}))`),
]).enableRLS();

export const slackChannelReceipts = channels.table("slack_receipts", {
  ...identity(),
  actorUserId: text("actor_user_id").notNull(),
  membershipGeneration: uuid("membership_generation").notNull(),
  idempotencyKey: text("idempotency_key").notNull(),
  requestHash: text("request_hash").notNull(),
  action: text("action").$type<SlackChannelCommand["action"]>().notNull(),
  targetId: uuid("target_id").notNull(),
  version: integer("version").notNull(),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  unique("slack_command_once").on(t.companyId, t.actorUserId, t.idempotencyKey),
  unique("slack_target_revision").on(t.companyId, t.targetId, t.version),
  check("slack_command_scope", sql`
    ${t.version} > 0 and ${t.requestHash} ~ '^[0-9a-f]{64}$' and ${t.idempotencyKey} ~ '^[A-Za-z0-9._:-]{1,128}$'
    and ${t.action} in ('grantGroup','grantMember','issueNonce','revokeGroup','revokeMember')`),
]).enableRLS();

// Each command is its own root. The immutable binding identifies the sender,
// its group, installation, both authorizers and the only permitted reply target.
// Rejections retain only a short-lived trigger digest and time window.
export const slackChannelInbox = channels.table("slack_inbox", {
  companyId: companyId(), triggerHash: text("trigger_hash").notNull(),
  signedAt: time("signed_at").notNull(), receivedAt: time("received_at").notNull(),
  requestHash: text("request_hash"), kind: text("kind").$type<"bind" | "todo">(),
  bindingId: uuid("binding_id"), bindingVersion: integer("binding_version"),
  deadline: time("deadline"),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.triggerHash] }),
  foreignKey({ name: "slack_origin", columns: [t.companyId, t.bindingId],
    foreignColumns: [slackChannelBindings.companyId, slackChannelBindings.id] }),
  index("slack_hourly").on(t.companyId, t.receivedAt, t.bindingId).where(sql`${t.bindingId} is not null`),
  index("slack_rejected_expiry").on(t.companyId, t.signedAt).where(sql`${t.bindingId} is null`),
  check("slack_inbox_scope", sql`
    ${t.triggerHash} ~ '^[0-9a-f]{64}$' and (
      num_nonnulls(${t.bindingId}, ${t.bindingVersion}, ${t.requestHash}, ${t.kind}, ${t.deadline}) = 0 or (
        num_nonnulls(${t.bindingId}, ${t.bindingVersion}, ${t.requestHash}, ${t.kind}, ${t.deadline}) = 5
        and ${t.kind} in ('bind','todo') and ${t.requestHash} ~ '^[0-9a-f]{64}$'
        and ${t.bindingVersion} > 0 and ${t.deadline} > ${t.receivedAt}))`),
]).enableRLS();
