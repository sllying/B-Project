import { and, eq, gt, sql } from "drizzle-orm";
import type { Request } from "express";
import { z } from "zod";
import { authSessions, authUsers, type Db, type invites } from "@paperclipai/db";
import { createCompanyInviteSchema } from "@paperclipai/shared";
import { forbidden, notFound, unauthorized } from "../errors.js";
import { normalizeJoinRequestEmail } from "../lib/join-request-dedupe.js";
import { ownerGrantSession } from "./owner-authorization.js";

type Invite = typeof invites.$inferSelect;
const email = createCompanyInviteSchema.shape.email.unwrap();
const humanRole = z.enum(["operator", "viewer"]);

export const puqiCompanyInviteSchema = z.union([
  z.strictObject({ allowedJoinTypes: z.literal("human"), email, humanRole }),
  createCompanyInviteSchema.extend({ allowedJoinTypes: z.literal("agent"), email: z.never().optional() }),
]);

// The plugin host also serializes invitation defaults through sanitizeRecord.
// The Secret suffix keeps the private address out of that projection too.
// No saved grant overrides: the native role defaults apply at approval.
const recipientDefaults = z.strictObject({
  puqiRecipientSecret: email,
  human: z.strictObject({ role: humanRole }),
});

export function puqiInviteDefaults(address: unknown, role: unknown) {
  return recipientDefaults.parse({ puqiRecipientSecret: address, human: { role } });
}

export function hasPuqiRecipient(invite: Invite) {
  return Object.hasOwn(invite.defaultsPayload ?? {}, "puqiRecipientSecret");
}

export function publicInvite(invite: Invite) {
  if (!hasPuqiRecipient(invite)) return invite;
  const { tokenHash: _tokenHash, ...visible } = invite;
  return { ...visible, defaultsPayload: null };
}

export function puqiInviteRecipient(invite: Invite, enabled: boolean) {
  // A mode change must never convert a private link to a bearer-only invite.
  if ((!enabled || invite.allowedJoinTypes === "agent") && !hasPuqiRecipient(invite)) return null;
  const parsed = recipientDefaults.safeParse(invite.defaultsPayload);
  if (!enabled || invite.inviteType !== "company_join" || invite.allowedJoinTypes !== "human" ||
      !invite.companyId || !invite.invitedByUserId || !parsed.success) {
    throw notFound("Invite not found");
  }
  return parsed.data.puqiRecipientSecret;
}

export function inviteRecipientSession(actor: Request["actor"], recipient: string) {
  const session = ownerGrantSession("authenticated", actor);
  if (!session || session === "local_trusted" || actor.authorizingUserId || actor.identityContextId || actor.runId) {
    throw unauthorized("Sign in with a personal session to accept this invitation");
  }
  if (normalizeJoinRequestEmail(actor.userEmail) !== recipient) {
    throw forbidden("Sign in with the invited account");
  }
  return session;
}

// Hold the login and its current account email through consumption. A pending
// request reviewed later uses its original requester, never the approver.
export async function assertInviteRecipient(
  tx: Db, recipient: string, userId: string, sessionId?: string,
) {
  const user = tx.select({ email: authUsers.email }).from(authUsers);
  const [account] = sessionId
    ? await user.innerJoin(authSessions, eq(authSessions.userId, authUsers.id)).where(and(
        eq(authUsers.id, userId), eq(authSessions.id, sessionId), gt(authSessions.expiresAt, sql`clock_timestamp()`),
      )).for("share")
    : await user.where(eq(authUsers.id, userId)).for("share");
  if (!account && sessionId) throw unauthorized("Sign in again to accept this invitation");
  if (normalizeJoinRequestEmail(account?.email) !== recipient) throw forbidden("Invited account required");
}
