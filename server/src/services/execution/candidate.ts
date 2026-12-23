import { isDeepStrictEqual } from "node:util";
import type { Db } from "@paperclipai/db";
import {
  executionCandidateSchema, type ExecutionCandidate, type ExecutionEffect, type ExecutionInput,
} from "@paperclipai/shared";
import { withCoordination } from "../coordination/access.js";
import { assertVersion, type CoordinationContext } from "../coordination/context.js";
import { decisionModelService } from "../decision-models.js";
import type { Principal } from "../quote-access.js";
import { executionAccess } from "./access.js";
import { currentEffect, updateEffect } from "./action-effects.js";
import { changed, expectedRejection, pendingGrant, replaceable, type Effect } from "./action-policy.js";
import { executionOffer, requireOffer } from "./authorize.js";
import { sameExecutionRoute, type ExecutionDecisionRoute } from "./decision.js";
import { holdExecutionCredits } from "./wallet.js";

type Claim = {
  actor: Principal; revision: string; issueId: string; cardVersion: number; effectId: string;
  version: number; receiptId: string; digest: string; input: ExecutionInput;
  route: ExecutionDecisionRoute; expiresAt: Date; maxCostCents: string;
};

// A successful provider response alone is insufficient. The wallet may
// reject delivery at settlement. A later credit reversal preserves the result.
export function settledCandidate(effect: Effect): ExecutionCandidate | null {
  if (effect.status !== "succeeded" || !effect.invocationId ||
      (effect.settlement !== "settled" && effect.settlement !== "reversed")) return null;
  const parsed = executionCandidateSchema.safeParse(effect.candidate);
  return parsed.success ? parsed.data : null;
}

export function projectEffect(effect: Effect, now: Date): ExecutionEffect {
  const { id, version, status, preview, decision, invocationId, settlement } = effect;
  return {
    id, version, preview, decision, invocationId, settlement,
    status: pendingGrant(effect) && effect.expiresAt <= now ? "expired" : status,
    createdAt: effect.createdAt.toISOString(), expiresAt: effect.expiresAt.toISOString(),
    receiptId: effect.consumeReceiptId ?? effect.receiptId,
    reconcileBy: effect.reconcileBy?.toISOString() ?? null, chargedUnits: effect.chargedUnits?.toString() ?? null,
    candidate: settledCandidate(effect),
  };
}

function requireClaim(effect: Effect | undefined, claim: Claim, now: Date, invocationId?: string) {
  if (!effect || effect.id !== claim.effectId || effect.companyId !== claim.actor.companyId ||
      effect.issueId !== claim.issueId || effect.cardVersion !== claim.cardVersion ||
      effect.userId !== claim.actor.userId || effect.actorRevision !== claim.revision ||
      !effect.approvalReceiptId || effect.consumeReceiptId !== claim.receiptId ||
      effect.preview.digest !== claim.digest || !isDeepStrictEqual(effect.preview.input, claim.input) ||
      effect.maxCostCents !== claim.maxCostCents || effect.expiresAt.getTime() !== claim.expiresAt.getTime() ||
      !(effect.expiresAt > now)) throw changed();
  if (invocationId === undefined) {
    if (effect.version !== claim.version || effect.status !== "approved" || !pendingGrant(effect)) throw changed();
  } else if (!((effect.version === claim.version + 1 && effect.status === "running") ||
      (effect.version === claim.version + 2 && effect.status === "unknown")) || effect.settlement !== "held" ||
      effect.invocationId !== invocationId || !effect.consumedAt || !effect.reconcileBy || effect.reconcileBy <= now) {
    throw changed();
  }
  return effect;
}

async function lockedClaim(ctx: CoordinationContext, claim: Claim, invocationId?: string) {
  const access = await executionAccess(ctx, claim.issueId, true, "execute");
  assertVersion(access.card.version, claim.cardVersion);
  const effect = requireClaim(await currentEffect(ctx, access.card, true), claim, await ctx.now(), invocationId);
  return { access, effect };
}

async function admit(tx: Db, claim: Claim, invocationId: string, route: ExecutionDecisionRoute) {
  if (!sameExecutionRoute(claim.route, route)) throw changed();
  // Savepoints on the native admission connection. The company, upstream
  // policies, invocation and native reservation are already locked here.
  await withCoordination(tx, claim.actor, claim.revision, true, async (ctx) => {
    const { access, effect } = await lockedClaim(ctx, claim);
    requireOffer(await executionOffer(ctx, access, "admit", effect, undefined, route), claim.digest);
    const now = await ctx.now();
    const reconcileBy = new Date(now.getTime() + effect.preview.reconciliationSeconds * 1000);
    await updateEffect(ctx, effect, { status: "running", settlement: "held", invocationId, consumedAt: now, reconcileBy }, now);
    await holdExecutionCredits(ctx.tx, ctx.companyId, effect.id, invocationId);
  });
}

// The immutable preview supplies the evidence, including input, digest and
// card version. Only a strictly validated choice pair can be stored against
// it. Loss of authority must not roll back upstream costs or publish a stale
// suggestion. Infrastructure failures remain unknown for native recovery.
async function validate(tx: Db, claim: Claim, invocationId: string, raw: ExecutionCandidate) {
  const candidate = executionCandidateSchema.safeParse(raw);
  if (!candidate.success) return null;
  try {
    return await withCoordination(tx, claim.actor, claim.revision, true, async (ctx) => {
      const { access, effect } = await lockedClaim(ctx, claim, invocationId);
      ctx.validUntil(effect.reconcileBy);
      const offer = requireOffer(await executionOffer(ctx, access, "held", effect), claim.digest);
      if (!sameExecutionRoute(claim.route, offer.route)) throw changed();
      return candidate.data;
    });
  } catch (error) {
    if (expectedRejection(error)) return null;
    throw error;
  }
}

// Only the native decision service can confirm non-admission. Recheck the
// original session and card before withdrawing this exact unconsumed claim.
async function withdrawRefusedClaim(db: Db, claim: Claim) {
  let checkingAccess = true;
  try {
    await withCoordination(db, claim.actor, claim.revision, true, async (ctx) => {
      const { card } = await executionAccess(ctx, claim.issueId, true, "execute");
      checkingAccess = false;
      if (card.version !== claim.cardVersion) return;
      const effect = await currentEffect(ctx, card, true);
      const now = await ctx.now();
      if (!effect || effect.id !== claim.effectId || replaceable(effect, now)) return;
      requireClaim(effect, claim, now);
      await updateEffect(ctx, effect, { status: "cancelled" }, now);
    });
  } catch (error) {
    // P1/P2 hide revoked access (404) and reject changed viewers (412).
    // The API reauthorizes the receipt independently. Never suppress a
    // conflicting invocation, failed update or uncertain commit.
    if (checkingAccess && expectedRejection(error) && (error.status === 404 || error.status === 412)) return;
    throw error;
  }
}

// Invoked by the API only after the winning command and receipt commit.
// No transaction object escapes the command. No catch-and-retry on faults.
export async function requestCandidate(db: Db, claim: Claim) {
  const { actor, issueId, route, input, maxCostCents, expiresAt } = claim;
  const result = await decisionModelService(db).executeCard({
    companyId: actor.companyId, userId: actor.userId, issueId,
  }, {
    route, input, maxCostCents, expiresAt,
    admit: (tx, binding) => admit(tx, claim, binding.invocationId, binding.route),
    validate: (tx, output) => validate(tx, claim, output.invocationId, output.candidate),
  });
  if (result.status === "unavailable") await withdrawRefusedClaim(db, claim);
}
