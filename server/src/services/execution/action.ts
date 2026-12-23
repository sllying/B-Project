import { executionEffects as effects, type Db } from "@paperclipai/db";
import type { ExecutionBlockReason, ExecutionCard, ExecutionCommand } from "@paperclipai/shared";
import { conflict } from "../../errors.js";
import {
  assertVersion, invisible, viewerRevision, type CommandResult, type CoordinationContext,
} from "../coordination/context.js";
import type { Principal } from "../quote-access.js";
import { executionAccess } from "./access.js";
import { currentEffect, updateEffect } from "./action-effects.js";
import {
  changed, executionActions, executionPacket, expectedRejection, pendingGrant, replaceable, type Effect,
} from "./action-policy.js";
import { assertTaskCurrent, executionOffer, requireOffer, type Access } from "./authorize.js";
import { readExecutionTaskRemaining } from "./budget.js";
import { projectEffect, requestCandidate, settledCandidate } from "./candidate.js";
import { executionEnabled } from "./decision.js";

type CardCommand = Exclude<ExecutionCommand, { action: "setBudget" }>;
type Prepared = CommandResult & { afterCommit?: () => Promise<void> };

function checkPrincipal(ctx: CoordinationContext, actor: Principal) {
  if (actor.companyId !== ctx.companyId || actor.userId !== ctx.userId || !actor.sessionId ||
      viewerRevision(actor, ctx.generation) !== ctx.viewerRevision) throw invisible();
}

// A human verifies a candidate against its original preview. The paid permit
// does not have to remain live for this free action. An expired or changed
// card, a new input revision or a P2 follow-up must not be signed as current.
async function reviewable(ctx: CoordinationContext, access: Access, effect: Effect, now: Date) {
  if (effect.decision || !settledCandidate(effect)) throw changed();
  await assertTaskCurrent(ctx, access);
  const { input } = executionPacket(access.card, access.issue, now);
  const original = effect.preview.input;
  if (original.inputCount !== input.inputCount || original.status !== input.status ||
      original.followUpCount !== input.followUpCount || original.pendingHelpCount !== input.pendingHelpCount ||
      original.blockerCount !== input.blockerCount) throw changed();
  ctx.validUntil(new Date(access.card.spec.finalDeadlineAt));
}

async function options(ctx: CoordinationContext, access: Access, effect: Effect | undefined, now: Date) {
  const view: Pick<ExecutionCard, "preview" | "blockers"> & { canReview: boolean } = {
    preview: null, blockers: [], canReview: false,
  };
  const existing = effect && !replaceable(effect, now) ? effect : undefined;
  const probe = ctx.fork();
  // Carry over the API's verified session deadline for a new disclosure.
  // An owner viewing a previously signed grant cannot extend its window.
  if (!existing && ctx.accessExpiresAt) probe.validUntil(new Date(ctx.accessExpiresAt), true);
  try {
    if (existing && !pendingGrant(existing)) {
      if (existing.status === "unknown") view.blockers.push("unknown");
      if (existing.status === "running") view.blockers.push("pending");
      if (existing.status === "succeeded" && !existing.decision) {
        await reviewable(probe, access, existing, now);
        probe.accept();
        view.canReview = true;
      }
    } else if (existing?.consumeReceiptId) {
      // The command has committed but admission may still be in progress.
      // Only a successful cancellation or expiry can retire this claim.
      view.blockers.push("pending");
    } else if (!existing && !access.isExecutor) {
      view.blockers.push(executionEnabled() ? "permission" : "disabled");
    } else if (Date.parse(access.card.spec.finalDeadlineAt) <= now.getTime()) {
      view.blockers.push("expired");
    } else {
      executionPacket(access.card, access.issue, now);
      const { offer, blockers } = await executionOffer(probe, access, "preview", existing);
      view.blockers.push(...blockers);
      if (offer) {
        probe.accept();
        if (!existing) view.preview = offer.terms.preview;
      }
    }
  } catch (error) {
    if (!expectedRejection(error)) throw error;
    const reason: ExecutionBlockReason = error.status === 404 || error.status === 403 ? "permission" :
      error.status === 412 ? "changed" : "card";
    view.blockers.push(reason);
  }
  return view;
}

export async function executionDetail(
  _db: Db, ctx: CoordinationContext, actor: Principal, issueId: string,
): Promise<ExecutionCard> {
  checkPrincipal(ctx, actor);
  const access = await executionAccess(ctx, issueId, false);
  const effect = await currentEffect(ctx, access.card, false);
  const now = await ctx.now();
  const view = await options(ctx, access, effect, now);
  const remainingUnits = access.isOwner ? await readExecutionTaskRemaining(ctx, issueId) : null;
  return {
    companyId: ctx.companyId, userId: ctx.userId, viewerRevision: ctx.viewerRevision,
    accessExpiresAt: ctx.accessExpiresAt, issueId, expectedVersion: access.card.version,
    blockers: view.blockers, preview: view.preview, remainingUnits,
    effect: effect ? projectEffect(effect, now) : null,
    actions: executionActions(access, effect, now, view.blockers, view.canReview),
  };
}

// API holds the request-key lock and has checked the private receipt first.
// The domain also serializes distinct keys via the native Issue and P2 card.
// The only writes are to the effect. This path cannot accept a P2 delivery.
export async function prepareExecution(
  db: Db, ctx: CoordinationContext, actor: Principal, command: CardCommand, receiptId: string,
): Promise<Prepared> {
  checkPrincipal(ctx, actor);
  const { issueId, expectedVersion } = command;
  const access = await executionAccess(ctx, issueId, true, command.action);
  assertVersion(access.card.version, expectedVersion);
  const effect = await currentEffect(ctx, access.card, true);
  if ("effectId" in command) {
    if (!effect || effect.id !== command.effectId) throw invisible();
    assertVersion(effect.version, command.effectVersion);
  }
  const now = await ctx.now();
  if (!executionActions(access, effect, now, [], command.action === "review").includes(command.action)) {
    throw conflict("该操作已处理或授权已失效，请刷新核对");
  }
  if (command.action === "authorize") {
    const { terms } = requireOffer(
      await executionOffer(ctx, access, "command", undefined, command.expiresAt), command.digest,
    );
    if (effect && pendingGrant(effect)) await updateEffect(ctx, effect, { status: "expired" }, now);
    const [row] = await ctx.tx.insert(effects).values({
      ...terms, companyId: ctx.companyId, issueId, cardVersion: expectedVersion,
      userId: ctx.userId, generation: ctx.generation, actorRevision: ctx.viewerRevision,
      createdAt: now, updatedAt: now, receiptId,
    }).onConflictDoNothing().returning({ targetId: effects.id, version: effects.version });
    if (!row) throw conflict("当前版本已有申请，请先核对");
    return row;
  }
  if (!effect) throw invisible();
  if (command.action === "cancel") return updateEffect(ctx, effect, { status: "cancelled" }, now);
  if (command.action === "review") {
    await reviewable(ctx, access, effect, now);
    return updateEffect(ctx, effect, {
      decision: command.decision, reviewerUserId: ctx.userId, reviewedAt: now, reviewReceiptId: receiptId,
    }, now);
  }
  const { route, terms } = requireOffer(await executionOffer(ctx, access, "command", effect), command.digest);
  if (command.action === "approve") {
    return updateEffect(ctx, effect, {
      status: "approved", approverUserId: ctx.userId, approverGeneration: ctx.generation,
      approverRevision: ctx.viewerRevision, approvalReceiptId: receiptId, approvedAt: now,
    }, now);
  }
  const result = await updateEffect(ctx, effect, { consumeReceiptId: receiptId }, now);
  const claim = {
    actor: { ...actor }, revision: ctx.viewerRevision, issueId, cardVersion: expectedVersion,
    effectId: effect.id, version: result.version, receiptId, digest: terms.preview.digest, input: terms.preview.input,
    route, maxCostCents: terms.maxCostCents, expiresAt: terms.expiresAt,
  };
  return { ...result, afterCommit: () => requestCandidate(db, claim) };
}
