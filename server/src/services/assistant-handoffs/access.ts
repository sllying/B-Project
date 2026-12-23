import { and, eq, sql } from "drizzle-orm";
import { assistantHandoffs as handoffs } from "@paperclipai/db";
import { invisible, type CoordinationContext } from "../coordination/context.js";
import { currentDeviceCard, deviceSession, type DeviceCard } from "../devices/access.js";

// withCoordination pins the actor, active membership and Better Auth session.
// The deployment switch and company state gate all material and new work.
// Future enterprise read-only/exit policy belongs here too, independently of
// paid model availability. Revocation and redacted status remain available.
export async function handoffSession(ctx: CoordinationContext, sessionId: string, enabled: boolean) {
  const session = await deviceSession(ctx, sessionId);
  return { sessionId, expiresAt: session.expiresAt, enabled: enabled === true && session.active && ctx.role !== "viewer" };
}

export type HandoffSession = Awaited<ReturnType<typeof handoffSession>>;

// No direct SELECT of artifact. Its separate accessor requires live authority.
export type Handoff = Pick<typeof handoffs.$inferSelect,
  "id" | "version" | "status" | "createdAt" | "issueId" | "cardVersion" | "delegationId" |
  "selection" | "packageDigest" | "expiresAt" | "artifactDigest">;

export const metadata: Pick<typeof handoffs, keyof Handoff> = {
  id: handoffs.id, version: handoffs.version, status: handoffs.status, createdAt: handoffs.createdAt,
  issueId: handoffs.issueId, cardVersion: handoffs.cardVersion, delegationId: handoffs.delegationId,
  selection: handoffs.selection, packageDigest: handoffs.packageDigest, expiresAt: handoffs.expiresAt,
  artifactDigest: handoffs.artifactDigest,
};

export function ownHandoffs(ctx: CoordinationContext, session: HandoffSession) {
  return and(eq(handoffs.companyId, ctx.companyId), eq(handoffs.userId, ctx.userId),
    eq(handoffs.sessionId, session.sessionId), eq(handoffs.membershipGeneration, ctx.generation),
    eq(handoffs.viewerRevision, ctx.viewerRevision));
}

// PostgreSQL compares the original grant at full precision, including a
// revoke/regrant within the same millisecond, and checks its own DB clock.
export const activeHandoff = sql<boolean>`assistant_handoffs.active_handoff(
  ${handoffs.companyId}, ${handoffs.id}, ${handoffs.version})`;

// Reuse executionAccess("execute") via currentDeviceCard. This includes the
// native Issue ACL, claim, goal, inputs, P1 and primary/backup P2 delegation.
// A new child scope per Issue prevents another card's shorter deadline from
// invalidating this card's original authorization window.
export async function handoffCard(
  ctx: CoordinationContext, session: HandoffSession, issueId: string, write: boolean,
) {
  if (!session.enabled) throw invisible();
  const scope = ctx.fork();
  scope.validUntil(session.expiresAt, true);
  const card = await currentDeviceCard(scope, issueId, write);
  return { card, accept: scope.accept };
}

export function sameCard(row: Handoff, card: DeviceCard) {
  return row.issueId === card.issueId && row.cardVersion === card.version &&
    (!card.grantChangedAt || card.grantChangedAt <= row.createdAt) && row.expiresAt <= card.expiresAt;
}
