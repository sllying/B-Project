import type { ExecutionCard, ExecutionCommand } from "@paperclipai/shared";

export type CardCommand = Exclude<ExecutionCommand, { action: "setBudget" }>;

// Project only the actions offered to this viewer. A replacement preview may
// accompany an old grant. Approval and execution always use the signed one.
export function actionModel(card: ExecutionCard, now: number) {
  if (card.accessExpiresAt && Date.parse(card.accessExpiresAt) <= now) return null;
  const { actions, effect, issueId, expectedVersion } = card;
  const task = { issueId, expectedVersion };
  const unused = effect?.settlement === "none" && !effect.invocationId;
  const replaceable = !effect || (unused && (effect.status === "cancelled" || effect.status === "expired"));
  const grant = unused && (effect.status === "requested" || effect.status === "approved") ? effect : null;
  const admitting = grant?.status === "approved" && card.blockers.includes("pending");
  const preview = grant?.preview ?? (replaceable ? card.preview : null);
  const expired = !!preview && (Date.parse(preview.expiresAt) <= now || (!!grant && Date.parse(grant.expiresAt) <= now));
  const canPay = !expired && !card.blockers.length;
  let primary: CardCommand | null = null;
  let secondary: CardCommand | null = null;

  if (replaceable && canPay && preview && actions.includes("authorize")) {
    primary = { action: "authorize", ...task, digest: preview.digest, expiresAt: preview.expiresAt };
  } else if (effect) {
    const target = { ...task, effectId: effect.id, effectVersion: effect.version };
    if (grant) {
      if (actions.includes("cancel")) secondary = { action: "cancel", ...target };
      const action = grant.status === "requested" ? "approve" : "execute";
      if (canPay && actions.includes(action)) {
        primary = { action, ...target, digest: grant.preview.digest };
      }
    } else if (effect.status === "succeeded" && effect.candidate && !effect.decision && actions.includes("review")) {
      primary = { action: "review", ...target, decision: "verify" };
      secondary = { action: "review", ...target, decision: "return" };
    }
  }

  // Reset the local confirmation synchronously, including on account and
  // permission changes. The signed digest binds the input, route and cap.
  const key = JSON.stringify([
    card.companyId, card.userId, card.viewerRevision, card.accessExpiresAt, primary, secondary,
    effect?.id, effect?.version, effect?.expiresAt, preview?.digest, preview?.expiresAt,
  ]);
  return { grant, preview, expired, admitting, primary, secondary, key };
}

export type ActionModel = NonNullable<ReturnType<typeof actionModel>>;
