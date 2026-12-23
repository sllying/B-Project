import { z } from "zod";
import { coordinationRevisionSchema } from "./coordination.js";

const id = z.string().uuid().toLowerCase();
const userId = z.string().min(1).max(255).regex(/^[^\s\u0000-\u001f\u007f]+$/u);
const timestamp = z.string().datetime({ offset: true });
const expectedVersion = z.number().int().positive().max(2147483647);
const installationRevision = coordinationRevisionSchema;
const hint = z.string().regex(/^\*{3}[A-Z0-9]{4}$/);
const policy = {
  direction: z.literal("inbound_ephemeral"),
  messageType: z.literal("slash_command"),
  hourlyLimit: z.number().int().min(1).max(120),
};

// The installation revision is an optimistic precondition. Only the server
// resolves the approved installation, signing key and current memberships.
export const slackChannelCommandSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("grantGroup"), installationRevision, ...policy,
    channelId: z.string().regex(/^[CG][A-Z0-9]{8,31}$/), expiresAt: timestamp,
  }),
  z.strictObject({
    action: z.literal("grantMember"), installationRevision, groupId: id, expectedVersion,
    userId, slackUserId: z.string().regex(/^(?!USLACKBOT$)[UW][A-Z0-9]{8,31}$/), expiresAt: timestamp,
  }),
  z.strictObject({ action: z.literal("issueNonce"), installationRevision, bindingId: id, expectedVersion }),
  z.strictObject({ action: z.literal("revokeMember"), bindingId: id, expectedVersion }),
  z.strictObject({ action: z.literal("revokeGroup"), groupId: id, expectedVersion }),
]);

export const slackChannelGroupSchema = z.strictObject({
  id, version: expectedVersion, channelHint: hint, ...policy, expiresAt: timestamp,
  status: z.enum(["active", "expired", "invalid"]),
});
export const slackChannelBindingSchema = z.strictObject({
  id, version: expectedVersion, groupId: id, userId, userHint: hint, expiresAt: timestamp,
  status: z.enum(["pending", "bound", "expired", "invalid"]), mine: z.boolean(),
  nonceExpiresAt: timestamp.nullable(), lastReceivedAt: timestamp.nullable(),
  receipt: z.literal("accepted").nullable(),
}).refine((b) => (b.lastReceivedAt === null) === (b.receipt === null)
  && (b.mine || b.lastReceivedAt === null)
  && (b.status !== "pending" || b.receipt === null)
  && (b.status !== "bound" || !b.mine || b.receipt === "accepted")
  && (b.nonceExpiresAt === null || (b.mine && b.status === "pending")));

export const slackChannelBoardSchema = z.strictObject({
  companyId: id, userId, viewerRevision: coordinationRevisionSchema,
  enabled: z.boolean(), canManage: z.boolean(), installationRevision: installationRevision.nullable(),
  // Older channel boards omit the installation deadline.
  installationExpiresAt: timestamp.nullable().optional(),
  accessExpiresAt: timestamp.nullable(),
  groups: z.array(slackChannelGroupSchema).max(100),
  bindings: z.array(slackChannelBindingSchema).max(1000),
}).refine((board) => {
  if (board.enabled !== (board.installationRevision !== null) || board.enabled !== (board.accessExpiresAt !== null)) return false;
  if (board.installationExpiresAt != null && (!board.canManage || !board.accessExpiresAt
    || Date.parse(board.installationExpiresAt) < Date.parse(board.accessExpiresAt))) return false;
  const groups = new Map(board.groups.map((group) => [group.id, group.status]));
  if (groups.size !== board.groups.length || (!board.enabled && board.groups.some((g) => g.status === "active"))) return false;
  const visible = new Set<string>();
  const bindings = new Set<string>();
  for (const binding of board.bindings) {
    const parent = groups.get(binding.groupId);
    if (!parent || bindings.has(binding.id) || binding.mine !== (binding.userId === board.userId)
      || (!board.canManage && !binding.mine)) return false;
    if (parent !== "active" && (binding.status === "pending" || binding.status === "bound")) return false;
    visible.add(binding.groupId);
    bindings.add(binding.id);
  }
  return board.canManage || visible.size === groups.size;
});

export const slackChannelResultSchema = z.strictObject({
  board: slackChannelBoardSchema,
  receipt: z.strictObject({ id, replayed: z.boolean() }),
  nonce: z.strictObject({
    value: z.string().regex(/^[A-Za-z0-9_-]{43}$/), expiresAt: timestamp,
  }).nullable(),
}).refine(({ board, receipt, nonce }) => !nonce || (!receipt.replayed && board.enabled
  && board.bindings.some((binding) => binding.mine && binding.nonceExpiresAt === nonce.expiresAt)));

export type SlackChannelCommand = z.infer<typeof slackChannelCommandSchema>;
export type SlackChannelGroup = z.infer<typeof slackChannelGroupSchema>;
export type SlackChannelBinding = z.infer<typeof slackChannelBindingSchema>;
export type SlackChannelBoard = z.infer<typeof slackChannelBoardSchema>;
export type SlackChannelResult = z.infer<typeof slackChannelResultSchema>;
