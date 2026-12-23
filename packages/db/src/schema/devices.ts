import type { DeviceCommand, DeviceJob, DeviceRequest, DeviceResponse, DeviceResult } from "@paperclipai/shared";
import { sql } from "drizzle-orm";
import {
  check, foreignKey, index, integer, jsonb, pgSchema, primaryKey, text, timestamp, unique, uniqueIndex, uuid,
} from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { coordinationCards } from "./coordination.js";

// 0526 enforces FORCE RLS, live session and card guards, and column grants.
// Only the two scoped accessors can read the signing material or activation signature.
export const devices = pgSchema("devices");
const time = (name: string) => timestamp(name, { withTimezone: true });
const identity = () => ({
  companyId: uuid("company_id").notNull().references(() => companies.id),
  id: uuid("id").defaultRandom().notNull(),
  createdAt: time("created_at").notNull().default(sql`clock_timestamp()`),
});
const card = () => ({
  issueId: uuid("issue_id").notNull(),
  cardVersion: integer("card_version").notNull(),
});

export const deviceBindings = devices.table("bindings", {
  ...identity(), ...card(),
  userId: text("user_id").notNull(),
  sessionId: text("session_id").notNull(), // Better Auth row id, never a session token
  membershipGeneration: uuid("membership_generation").notNull(),
  viewerRevision: text("viewer_revision").notNull(),
  generation: integer("generation").notNull().default(1),
  devicePublicKey: text("device_public_key").notNull(),
  deviceFingerprint: text("device_fingerprint").notNull(),
  scope: text("scope").notNull(),
  registrationHash: text("registration_hash").notNull(),
  origin: text("origin").notNull(),
  serverPublicKey: text("server_public_key").notNull(),
  serverPrivateKeyMaterial: jsonb("server_private_key_material").$type<Record<string, unknown>>().notNull(),
  pairingSignature: text("pairing_signature").notNull(),
  expiresAt: time("expires_at").notNull(),
  confirmedAt: time("confirmed_at"),
  revokedAt: time("revoked_at"),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  foreignKey({ name: "device_card_fk", columns: [t.companyId, t.issueId],
    foreignColumns: [coordinationCards.companyId, coordinationCards.issueId] }),
  unique("device_binding_card").on(t.companyId, t.id, t.issueId, t.cardVersion),
  unique("device_registration_once").on(t.companyId, t.registrationHash),
  index("device_session").on(t.companyId, t.userId, t.sessionId, t.createdAt),
  check("device_binding_scope", sql`
    ${t.cardVersion} > 0 and ${t.generation} > 0 and ${t.viewerRevision} ~ '^[0-9a-f]{64}$'
    and ${t.registrationHash} ~ '^[0-9a-f]{64}$' and ${t.scope} ~ '^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$'
    and ${t.devicePublicKey} ~ '^[A-Za-z0-9_-]{85}[AQgw]$'
    and ${t.deviceFingerprint} = encode(sha256(decode(translate(${t.devicePublicKey}, '-_', '+/') || '==', 'base64')), 'hex')
    and ${t.serverPublicKey} ~ '^[A-Za-z0-9_-]{85}[AQgw]$' and ${t.pairingSignature} ~ '^[A-Za-z0-9_-]{85}[AQgw]$'
    and length(${t.origin}) <= 300 and (${t.origin} = 'http://127.0.0.1:17127' or ${t.origin} ~ '^https://[][a-z0-9.:-]+$')
    and isfinite(${t.createdAt}) and ${t.expiresAt} > ${t.createdAt}
    and ${t.expiresAt} <= ${t.createdAt} + interval '24 hours'
    and (${t.confirmedAt} is null or (${t.confirmedAt} >= ${t.createdAt} and ${t.confirmedAt} < ${t.expiresAt}))
    and (${t.revokedAt} is null or ${t.revokedAt} >= ${t.createdAt})`),
  check("device_encrypted_key", sql`
    jsonb_typeof(${t.serverPrivateKeyMaterial}) = 'object'
    and ${t.serverPrivateKeyMaterial} @> '{"scheme":"local_encrypted_v1"}'::jsonb
    and ${t.serverPrivateKeyMaterial} - array['scheme','iv','tag','ciphertext'] = '{}'::jsonb
    and jsonb_typeof(${t.serverPrivateKeyMaterial}->'iv') is not distinct from 'string'
    and jsonb_typeof(${t.serverPrivateKeyMaterial}->'tag') is not distinct from 'string'
    and jsonb_typeof(${t.serverPrivateKeyMaterial}->'ciphertext') is not distinct from 'string'
    and length(${t.serverPrivateKeyMaterial}->>'iv') = 16 and length(${t.serverPrivateKeyMaterial}->>'tag') = 24
    and length(${t.serverPrivateKeyMaterial}->>'ciphertext') between 1 and 4096`),
]).enableRLS();

export const deviceJobs = devices.table("jobs", {
  ...identity(), ...card(),
  bindingId: uuid("binding_id").notNull(),
  generation: integer("generation").notNull(),
  version: integer("version").notNull().default(1),
  status: text("status").$type<DeviceJob["status"]>().notNull().default("waiting"),
  fencingToken: integer("fencing_token").notNull().default(0),
  nonceHash: text("nonce_hash"),
  leaseExpiresAt: time("lease_expires_at"),
  result: jsonb("result").$type<DeviceResult>(),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  foreignKey({ name: "device_job_card_fk", columns: [t.companyId, t.bindingId, t.issueId, t.cardVersion],
    foreignColumns: [deviceBindings.companyId, deviceBindings.id, deviceBindings.issueId, deviceBindings.cardVersion] }),
  uniqueIndex("device_one_live_job").on(t.companyId, t.bindingId).where(sql`${t.status} in ('waiting','leased')`),
  index("device_binding_jobs").on(t.companyId, t.bindingId, t.createdAt),
  check("device_lease", sql`
    ${t.generation} > 0 and ${t.version} > 0 and ${t.fencingToken} >= 0
    and ${t.status} in ('waiting','leased','succeeded','failed','declined','cancelled','expired')
    and (${t.leaseExpiresAt} is not null) = (${t.status} = 'leased')
    and (${t.leaseExpiresAt} is null or (isfinite(${t.leaseExpiresAt}) and ${t.leaseExpiresAt} > ${t.createdAt}))
    and (${t.nonceHash} is null or (${t.fencingToken} > 0 and ${t.nonceHash} ~ '^[0-9a-f]{64}$'))
    and (${t.status} not in ('leased','succeeded','failed','declined') or ${t.nonceHash} is not null)
    and (${t.status} <> 'waiting' or ${t.nonceHash} is null)`),
  check("device_csv_result", sql`
    case when ${t.status} = 'succeeded' then (
      ${t.result} = jsonb_build_object('status', 'succeeded', 'bytes', (${t.result}->>'bytes')::integer,
        'rows', (${t.result}->>'rows')::integer, 'columns', (${t.result}->>'columns')::integer, 'sha256', ${t.result}->>'sha256')
      and (${t.result}->>'bytes')::integer between 1 and 10485760 and (${t.result}->>'sha256') ~ '^[0-9a-f]{64}$'
      and (${t.result}->>'rows')::integer between 1 and least(100000, (${t.result}->>'bytes')::integer)
      and (${t.result}->>'columns')::integer between 1 and 4096
      and (${t.result}->>'rows')::bigint * (${t.result}->>'columns')::bigint <= (${t.result}->>'bytes')::bigint + 1
    ) is true when ${t.status} in ('failed','declined') then
      ${t.result} is not distinct from jsonb_build_object('status', ${t.status})
    else ${t.result} is null end`),
]).enableRLS();

// Store digests, the target version and the outcome. Never retain signed
// request bodies, raw pairing codes, lease nonces or cached board responses.
export const deviceReceipts = devices.table("receipts", {
  ...identity(),
  actorUserId: text("actor_user_id").notNull(),
  membershipGeneration: uuid("membership_generation").notNull(),
  sessionId: text("session_id").notNull(),
  source: text("source").$type<"board" | "device">().notNull(),
  idempotencyKey: text("idempotency_key").notNull(),
  requestHash: text("request_hash").notNull(),
  action: text("action").$type<DeviceCommand["action"] | DeviceRequest["action"]>().notNull(),
  bindingId: uuid("binding_id").notNull(),
  targetId: uuid("target_id").notNull(),
  version: integer("version").notNull(),
  responseStatus: text("response_status").$type<DeviceResponse["status"]>(),
  leaseHash: text("lease_hash"),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.id] }),
  foreignKey({ name: "device_receipt_binding_fk", columns: [t.companyId, t.bindingId],
    foreignColumns: [deviceBindings.companyId, deviceBindings.id] }),
  unique("device_request_once").on(t.companyId, t.actorUserId, t.source, t.idempotencyKey),
  uniqueIndex("device_completion_once").on(t.companyId, t.bindingId, t.targetId, t.leaseHash)
    .where(sql`${t.leaseHash} is not null`),
  check("device_receipt_scope", sql`
    ${t.version} > 0 and ${t.requestHash} ~ '^[0-9a-f]{64}$' and ${t.idempotencyKey} ~ '^[0-9a-f]{64}$'
    and (${t.leaseHash} is null or ${t.leaseHash} ~ '^[0-9a-f]{64}$')
    and ((${t.source} = 'board' and ${t.action} in ('pair','revoke','start','cancel','retry')
           and ${t.responseStatus} is null and ${t.leaseHash} is null)
      or (${t.source} = 'device' and ${t.responseStatus} is not null
        and (${t.leaseHash} is not null) = (${t.action} = 'complete' and ${t.responseStatus} = 'accepted')
        and ((${t.action} = 'confirm' and ${t.responseStatus} in ('confirmed','stopped'))
          or (${t.action} = 'poll' and ${t.responseStatus} in ('idle','leased','stopped'))
          or (${t.action} = 'check' and ${t.responseStatus} in ('leased','accepted','stopped'))
          or (${t.action} = 'complete' and ${t.responseStatus} in ('accepted','stopped')))))`),
]).enableRLS();
