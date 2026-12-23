import { and, eq, sql } from "drizzle-orm";
import { authSessions, companies, deviceBindings as bindings, quoteGrants, quotes } from "@paperclipai/db";
import type { DeviceRequest } from "@paperclipai/shared";
import { conflict } from "../../errors.js";
import { assertVersion, invisible, type CoordinationContext } from "../coordination/context.js";
import { checkOpenIssue } from "../coordination/responsibility-rules.js";
import { executionAccess } from "../execution/access.js";
import { assertTaskCurrent } from "../execution/authorize.js";

// Never SELECT either the encrypted server key or the stored pairing signature.
// The two narrow PG functions independently authorize these operations.
export const bindingFields = {
  id: bindings.id, companyId: bindings.companyId, userId: bindings.userId, sessionId: bindings.sessionId,
  membershipGeneration: bindings.membershipGeneration, viewerRevision: bindings.viewerRevision,
  issueId: bindings.issueId, cardVersion: bindings.cardVersion, generation: bindings.generation,
  devicePublicKey: bindings.devicePublicKey, deviceFingerprint: bindings.deviceFingerprint, scope: bindings.scope,
  serverPublicKey: bindings.serverPublicKey, registrationHash: bindings.registrationHash, origin: bindings.origin,
  createdAt: bindings.createdAt, confirmedAt: bindings.confirmedAt, revokedAt: bindings.revokedAt, expiresAt: bindings.expiresAt,
};

export type Binding = Pick<typeof bindings.$inferSelect, keyof typeof bindingFields>;

export function ownBindings(ctx: CoordinationContext, sessionId: string) {
  return and(eq(bindings.companyId, ctx.companyId), eq(bindings.userId, ctx.userId),
    eq(bindings.sessionId, sessionId), eq(bindings.membershipGeneration, ctx.generation),
    eq(bindings.viewerRevision, ctx.viewerRevision));
}

// withCoordination pins and checks this Better Auth row before and after the
// savepoint. Also bind the lifetime of issued capabilities to its deadline.
export async function deviceSession(ctx: CoordinationContext, sessionId: string) {
  const [session] = await ctx.tx.select({ expiresAt: authSessions.expiresAt }).from(authSessions).where(and(
    eq(authSessions.id, sessionId), eq(authSessions.userId, ctx.userId),
    sql`${authSessions.expiresAt} > clock_timestamp()`,
  ));
  if (!session?.expiresAt) throw invisible();
  ctx.validUntil(session.expiresAt, true);
  const [company] = await ctx.tx.select({ status: companies.status }).from(companies)
    .where(eq(companies.id, ctx.companyId)).for("share");
  if (!company) throw invisible();
  return { expiresAt: session.expiresAt, active: company.status === "active" };
}

// Read probes also require native issue:mutate. No owner/manager fallback.
// P2 locks the Issue (serializing P1 grants), card, then its delegation.
export async function currentDeviceCard(ctx: CoordinationContext, issueId: string, write: boolean) {
  const access = await executionAccess(ctx, issueId, write, "execute");
  const { card, issue } = access;
  checkOpenIssue(issue);
  if (card.status !== "active" || !card.claimedAt || card.wait || card.pausedFrom || card.completedAt) {
    throw conflict("请先核对当前任务和认领状态");
  }
  await assertTaskCurrent(ctx, access);

  const deadline = new Date(card.spec.finalDeadlineAt);
  if (!(deadline > await ctx.now())) throw conflict("任务期限已过");
  ctx.validUntil(deadline, true);

  // A grant restored after revocation must not resurrect a previous binding.
  const [grant] = ctx.role === "owner" ? [] : await ctx.tx.select({ updatedAt: quoteGrants.updatedAt })
    .from(quotes).innerJoin(quoteGrants, and(
      eq(quoteGrants.companyId, quotes.companyId), eq(quoteGrants.quoteId, quotes.id),
      eq(quoteGrants.userId, ctx.userId),
    )).where(and(eq(quotes.companyId, ctx.companyId), eq(quotes.issueId, issueId)));
  if (!ctx.accessExpiresAt) throw invisible();
  return { issueId, version: card.version, grantChangedAt: grant?.updatedAt, expiresAt: new Date(ctx.accessExpiresAt) };
}

export type DeviceCard = Awaited<ReturnType<typeof currentDeviceCard>>;

export function currentScope(
  row: Pick<Binding, "issueId" | "cardVersion" | "origin" | "createdAt" | "expiresAt">,
  card: DeviceCard, origin: string | null,
) {
  return row.issueId === card.issueId && row.cardVersion === card.version && row.origin === origin &&
    (!card.grantChangedAt || card.grantChangedAt <= row.createdAt) && row.expiresAt <= card.expiresAt;
}

// Issuance, confirmation, dispatch, reconciliation, cancellation and completion
// all serialize on the same binding before checking or changing a job.
export async function lockedBinding(
  ctx: CoordinationContext, sessionId: string, id: string, card: DeviceCard, origin: string,
) {
  const [row] = await ctx.tx.select(bindingFields).from(bindings)
    .where(and(ownBindings(ctx, sessionId), eq(bindings.id, id)))
    .for("update");
  if (!row || row.revokedAt || !currentScope(row, card, origin) || !(row.expiresAt > await ctx.now())) throw invisible();
  ctx.validUntil(row.expiresAt, true);
  return row;
}

// Only called inside withCoordination using the original user/session from
// lookup_device after verifying the request. This first read grants no rights.
export async function lockDeviceAccess(
  ctx: CoordinationContext, sessionId: string, request: DeviceRequest, origin: string,
) {
  if (!origin || request.companyId !== ctx.companyId) throw invisible();
  const [candidate] = await ctx.tx.select({ issueId: bindings.issueId }).from(bindings)
    .where(and(ownBindings(ctx, sessionId), eq(bindings.id, request.bindingId)));
  if (!candidate) throw invisible();
  if (!(await deviceSession(ctx, sessionId)).active) throw invisible();
  const card = await currentDeviceCard(ctx, candidate.issueId, true);
  const row = await lockedBinding(ctx, sessionId, request.bindingId, card, origin);
  if (row.deviceFingerprint !== request.deviceFingerprint || row.scope !== request.scope ||
      (request.action !== "confirm" && !row.confirmedAt)) throw invisible();
  assertVersion(row.generation, request.generation);
  return row;
}
