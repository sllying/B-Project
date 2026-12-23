import { z } from "zod";
import {
  ASSISTANT_ARTIFACT_MAX_BYTES, assistantArtifactSchema, assistantPackageSchema,
  assistantSelectionSchema, parseAssistantArtifact,
} from "./assistant-artifact.js";
import { coordinationIdempotencyKeySchema, coordinationRevisionSchema } from "./coordination.js";

export const assistantHandoffIdempotencyKeySchema = coordinationIdempotencyKeySchema;
const id = z.string().uuid().lowercase();
const version = z.number().int().positive().max(2147483647);
const digest = coordinationRevisionSchema;
const timestamp = z.string().max(35).datetime({ offset: true });
const card = { issueId: id, expectedVersion: version };
const target = { handoffId: id, handoffVersion: version };
const decision = { ...card, ...target, artifactDigest: digest };

// Keep the original JSON string across both POSTs. Turning it into an object
// in the transport layer would silently discard duplicate keys.
export const assistantHandoffCommandSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("issue"), ...card, selection: assistantSelectionSchema,
    ttlMinutes: z.number().int().min(1).max(60),
  }),
  z.strictObject({
    action: z.literal("import"), ...card, ...target,
    raw: z.string().min(1).max(ASSISTANT_ARTIFACT_MAX_BYTES).refine((raw) => parseAssistantArtifact(raw) !== null),
  }),
  z.strictObject({ action: z.literal("confirm"), ...decision }),
  z.strictObject({ action: z.literal("reject"), ...decision }),
  z.strictObject({ action: z.literal("revoke"), ...target }),
]);

// Only the internal handoff id survives redaction. The independent random
// delegation id goes into the file and cannot identify the card or its issuer.
export const assistantHandoffItemSchema = z.strictObject({
  id, version, mine: z.boolean(), expiresAt: timestamp,
  status: z.enum(["pending", "imported", "confirmed", "rejected", "revoked", "expired", "invalid"]),
  issueId: id.nullable(), cardVersion: version.nullable(), selection: assistantSelectionSchema.nullable(),
  delegationId: z.uuidv4().lowercase().nullable(), packageDigest: digest.nullable(),
  artifact: assistantArtifactSchema.nullable(), artifactDigest: digest.nullable(),
}).refine((item) => {
  const { status, issueId, cardVersion, selection, delegationId, packageDigest, artifact, artifactDigest } = item;
  if (!item.mine || (status !== "pending" && status !== "imported" && status !== "confirmed")) {
    return [issueId, cardVersion, selection, delegationId, packageDigest, artifact, artifactDigest]
      .every((field) => field === null);
  }
  if (!issueId || !cardVersion || !selection || !delegationId || !packageDigest ||
      delegationId === item.id || delegationId === issueId) return false;
  if (status === "pending") return artifact === null && artifactDigest === null;
  return artifactDigest !== null && artifact?.delegationId === delegationId && artifact.packageDigest === packageDigest;
});

export const assistantHandoffBoardSchema = z.strictObject({
  companyId: id, userId: z.string().min(1).max(255).regex(/^[^\s\u0000-\u001f\u007f]+$/u),
  viewerRevision: coordinationRevisionSchema, accessExpiresAt: timestamp.nullable(),
  enabled: z.boolean(), canManage: z.boolean(),
  handoffs: z.array(assistantHandoffItemSchema).max(200),
}).refine((board) => {
  const ids = new Set<string>();
  const delegations = new Set<string>();
  return board.handoffs.every((item) => {
    if (ids.has(item.id) || (!item.mine && !board.canManage)) return false;
    ids.add(item.id);
    if (item.delegationId === null) return true;
    if (delegations.has(item.delegationId) || item.delegationId === board.companyId) return false;
    delegations.add(item.delegationId);
    return board.enabled && board.accessExpiresAt !== null &&
      Date.parse(board.accessExpiresAt) <= Date.parse(item.expiresAt);
  });
});

// Never cache a package in a receipt. A freshly authorized projection of
// that exact pending issue is required even if recovering a lost response.
export const assistantHandoffWriteResultSchema = z.strictObject({
  board: assistantHandoffBoardSchema,
  receipt: z.strictObject({ id, replayed: z.boolean() }),
  package: assistantPackageSchema.nullable(),
}).refine(({ board, package: pack }) => !pack || board.handoffs.some((item) =>
  item.mine && item.status === "pending" && item.delegationId === pack.delegationId &&
  item.packageDigest === pack.packageDigest && item.expiresAt === pack.expiresAt &&
  item.selection?.template === pack.template && item.selection.checks.length === pack.checks.length &&
  item.selection.checks.every((check) => pack.checks.includes(check))));

export type AssistantHandoffCommand = z.infer<typeof assistantHandoffCommandSchema>;
export type AssistantHandoffItem = z.infer<typeof assistantHandoffItemSchema>;
export type AssistantHandoffBoard = z.infer<typeof assistantHandoffBoardSchema>;
export type AssistantHandoffWriteResult = z.infer<typeof assistantHandoffWriteResultSchema>;
