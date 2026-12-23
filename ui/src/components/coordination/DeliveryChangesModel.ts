import {
  coordinationDeliverySchema, type CoordinationCardDetail, type CoordinationDelivery,
  type CoordinationHistory, type QuoteEvidence,
} from "@paperclipai/shared";

// Two projections of one submission must agree exactly, including array order.
// Normalized references are only for comparing *different* submissions.
function matches(delivery: CoordinationDelivery | null, snapshot: CoordinationDelivery) {
  return !!delivery && delivery.result === snapshot.result && delivery.spentCents === snapshot.spentCents
    && delivery.evidence.length === snapshot.evidence.length
    && delivery.evidence.every((ref, i) => ref.source === snapshot.evidence[i].source
      && ref.version === snapshot.evidence[i].version);
}

function reference(value: string) {
  return value.normalize("NFKC").replace(/[\p{Cf}\s]/gu, "").toLowerCase();
}

type Sources = Map<string, Map<string, QuoteEvidence>>;

// As in deliveryError, one source may have multiple distinct versions.
function indexEvidence(delivery: CoordinationDelivery) {
  if (!delivery.result.trim() || !delivery.evidence.length
    || !coordinationDeliverySchema.shape.spentCents.safeParse(delivery.spentCents).success) return null;
  const sources: Sources = new Map();
  for (const ref of delivery.evidence) {
    const source = reference(ref.source);
    const version = reference(ref.version);
    const versions = sources.get(source) ?? new Map<string, QuoteEvidence>();
    if (!source || !version || versions.has(version)) return null;
    versions.set(version, ref);
    sources.set(source, versions);
  }
  return sources;
}

export function deliveryPair(card: CoordinationCardDetail) {
  const { delivery, decision, status, version, history } = card;
  if (!delivery || card.managementOnly !== false || card.hasPendingConflict !== false || history.length < 3) return null;
  const pending = status === "submitted" && decision === null;
  const accepted = status === "accepted" && decision?.decision === "accept";
  if ((!pending && !accepted) || card.reviewerUserId !== card.spec.reviewerUserId) return null;

  // recordDelivery increments once on submit and again on review. Scope changes
  // can leave gaps between attempts. Never fill them from firstDecision.
  const submittedVersion = decision ? version - 1 : version;
  const events = new Map<number, CoordinationHistory>();
  let returnedVersion = 0;
  for (const event of history) {
    const v = event.cardVersion;
    if (!Number.isSafeInteger(v) || v < 1 || v > version || events.has(v)) return null;
    events.set(v, event);
    if (v < submittedVersion && v > returnedVersion) returnedVersion = v;
  }
  const submitted = events.get(submittedVersion);
  if (submitted?.decision !== null || submitted.actorUserId !== card.executorUserId
    || !matches(submitted.delivery, delivery)) return null;
  if (decision) {
    const review = events.get(version);
    if (review?.decision?.decision !== "accept" || review.actorUserId !== card.reviewerUserId
      || decision.reviewerUserId !== card.reviewerUserId || review.decision.reviewerUserId !== decision.reviewerUserId
      || review.decision.reason !== decision.reason || review.decision.decidedAt !== decision.decidedAt
      || !matches(review.delivery, delivery)) return null;
  }
  const returned = events.get(returnedVersion);
  const original = events.get(returnedVersion - 1);
  if (returned?.decision?.decision !== "return" || !returned.decision.reason.trim() || !returned.delivery
    || returned.actorUserId !== returned.decision.reviewerUserId
    || original?.decision !== null || !matches(original.delivery, returned.delivery)) return null;

  const previous = returned.delivery;
  if (delivery.spentCents < Math.max(previous.spentCents, card.spentBaselineCents)
    || delivery.spentCents > card.spec.budgetCents) return null;
  const before = indexEvidence(previous);
  const after = indexEvidence(delivery);
  if (!before || !after) return null;
  return { returnedVersion, submittedVersion, reason: returned.decision.reason, previous, delivery, before, after };
}

export function evidenceChanges(before: Sources, after: Sources) {
  const added: QuoteEvidence[] = [];
  const removed: QuoteEvidence[] = [];
  const kept: QuoteEvidence[] = [];
  const changed: (QuoteEvidence & { previousVersion: string })[] = [];
  for (const source of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(source);
    const current = after.get(source);
    const outgoing: QuoteEvidence[] = [];
    const incoming: QuoteEvidence[] = [];
    for (const [version, ref] of old ?? []) {
      if (!current?.has(version)) outgoing.push(ref);
    }
    for (const [version, ref] of current ?? []) {
      (old?.has(version) ? kept : incoming).push(ref);
    }
    // Multiple replacements at a source have no explicit one-to-one pairing.
    if (outgoing.length === 1 && incoming.length === 1) {
      changed.push({ ...incoming[0], previousVersion: outgoing[0].version });
    } else {
      for (const ref of outgoing) removed.push(ref);
      for (const ref of incoming) added.push(ref);
    }
  }
  return { added, removed, kept, changed };
}
