import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { authSessions, companyMemberships, principalPermissionGrants, type Db } from "@paperclipai/db";
import type { DeploymentMode, PermissionKey } from "@paperclipai/shared";
import type { Request } from "express";
import { forbidden } from "../errors.js";
import { authorizationService } from "./authorization.js";
import { withFreshAuthorizationReads } from "./authorization-read-scope.js";
import { resolveHumanInviteRole } from "./company-member-roles.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type OwnerGrantSession = { userId: string; sessionId: string } | "local_trusted" | null;

export function ownerGrantSession(mode: DeploymentMode, actor: Request["actor"]): OwnerGrantSession {
  if (mode === "local_trusted") return "local_trusted";
  if (actor.type !== "board" || actor.source !== "session" || !actor.sessionId ||
      !actor.userId || actor.userId === "local-board" || actor.onBehalfOfUserId || actor.agentId || actor.keyId) {
    return null;
  }
  return { userId: actor.userId, sessionId: actor.sessionId };
}

export function requiresOwnerApproval(
  mode: DeploymentMode,
  invite: { allowedJoinTypes: string; defaultsPayload: Record<string, unknown> | null },
) {
  return mode !== "local_trusted" && invite.allowedJoinTypes !== "agent" &&
    resolveHumanInviteRole(invite.defaultsPayload) === "owner";
}

const permissions = {
  manage: ["users:manage_permissions"],
  approve: ["users:manage_permissions", "joins:approve"],
  invite: ["users:manage_permissions", "joins:approve", "users:invite"],
} satisfies Record<string, PermissionKey[]>;

export async function checkOwnerTransition(
  tx: Db | Tx,
  member: Pick<typeof companyMemberships.$inferSelect, "companyId" | "principalType" | "membershipRole" | "status">,
  role: string | null,
  session?: OwnerGrantSession,
) {
  // Plugins have no board session. Enforce the route's peer protection here
  // too, under the target's row lock, including concurrent promotions.
  if (member.membershipRole === "owner") {
    throw forbidden("Cannot edit another owner");
  }
  if (role === "owner") {
    if (member.principalType !== "user") throw forbidden("Only people can be company owners");
    await assertOwnerGrant(tx, member.companyId, session, "manage");
  }
}

// Hold the session, membership and original grants through the write. A board
// key or an instance override must never stand in for the company's owner.
export async function assertOwnerGrant(
  tx: Db | Tx,
  companyId: string,
  session: OwnerGrantSession | undefined,
  operation: keyof typeof permissions,
) {
  if (session === "local_trusted") return;
  if (!session) throw forbidden("An active company owner's session is required");
  const { userId, sessionId } = session;
  const required = permissions[operation];
  const locked = await tx.select({ permissionKey: principalPermissionGrants.permissionKey })
    .from(companyMemberships)
    .innerJoin(authSessions, eq(authSessions.userId, companyMemberships.principalId))
    .innerJoin(principalPermissionGrants, and(
      eq(principalPermissionGrants.companyId, companyMemberships.companyId),
      eq(principalPermissionGrants.principalType, companyMemberships.principalType),
      eq(principalPermissionGrants.principalId, companyMemberships.principalId),
    ))
    .where(and(
      eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, userId), eq(companyMemberships.status, "active"),
      eq(companyMemberships.membershipRole, "owner"),
      eq(authSessions.id, sessionId), gt(authSessions.expiresAt, sql`clock_timestamp()`),
      inArray(principalPermissionGrants.permissionKey, required),
    )).for("share");
  const auth = authorizationService(tx);
  await withFreshAuthorizationReads(async () => {
    for (const permissionKey of required) {
      if (!locked.some(row => row.permissionKey === permissionKey) ||
          !(await auth.decidePrincipalGrant({
            companyId, principalType: "user", principalId: userId, permissionKey, action: permissionKey,
          })).allowed) {
        throw forbidden("Only an active company owner with the required permissions can grant ownership");
      }
    }
  });
}
