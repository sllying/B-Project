import { z } from "zod";
import { quoteEvidenceSchema, quoteIdempotencyKeySchema } from "./quotes.js";

const id = z.string().uuid().toLowerCase();
const label = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\u0000-\u001f\u007f]+$/u);
const userId = label(255);
const timestamp = z.string().datetime({ offset: true });
const version = z.number().int().positive().max(2147483647);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
// Internal, manually declared consumption in USD cents, as in the native budget.
const cost = z.number().int().nonnegative().max(1_000_000_000_000);
const reason = label(500);
const audience = z.array(userId).min(1).refine((ids) => ids.length === new Set(ids).size);
const line = { lineId: label(128), lineVersion: version };
const card = { issueId: id, expectedVersion: version };
const request = { ...card, requestId: id, requestVersion: version };
const evidence = quoteEvidenceSchema;
export const coordinationIdempotencyKeySchema = quoteIdempotencyKeySchema;
export const coordinationRevisionSchema = digest;
export const coordinationBindingRoleSchema = z.enum(["primary", "backup", "owner", "supervisor", "manage", "use", "assist"]);
export const coordinationKindSchema = z.enum(["create", "modify", "complete", "delete"]);
export const COORDINATION_PROPOSAL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const coordinationStatusSchema = z.enum([
  "assigned", "active", "waiting", "paused", "submitted", "accepted", "completed", "archived",
]);
const binding = {
  userId, position: label(100), role: coordinationBindingRoleSchema, agentId: id.nullable(),
  issueId: id.nullable(), expiresAt: timestamp,
  double: z.strictObject({
    name: label(64), instructions: z.string().trim().min(1).max(1200).regex(/^[^\u0000]+$/u),
  }).optional(),
};
const note = {
  agentId: id.nullable(), bindingId: id.nullable(), conversationId: id,
  content: z.string().trim().min(1).max(4000).regex(/^[^\u0000]+$/u), remindAt: timestamp.nullable(),
};
export const coordinationInputSchema = z.strictObject({ lineId: line.lineId, version, evidence });
const specFields = z.strictObject({
  ownerUserId: userId, executorUserId: userId, reviewerUserId: userId,
  bindingId: id.nullable(), backupBindingId: id.nullable(), agentId: id.nullable(),
  inputs: z.array(coordinationInputSchema).min(1).refine(
    (rows) => new Set(rows.map((row) => row.lineId)).size === rows.length,
  ),
  output: label(500), acceptance: label(500), audienceUserIds: audience,
  nextCheckinAt: timestamp, finalDeadlineAt: timestamp, budgetCents: cost,
}).refine((s) => Date.parse(s.nextCheckinAt) <= Date.parse(s.finalDeadlineAt)
  && (!s.agentId || !!s.bindingId) && (!s.backupBindingId || s.backupBindingId !== s.bindingId));

function validReviewScope(s: z.infer<typeof specFields>, approverUserId: string) {
  return s.executorUserId !== s.reviewerUserId || (
    s.ownerUserId === s.executorUserId && s.ownerUserId === approverUserId
    && s.audienceUserIds.length === 1 && s.audienceUserIds[0] === s.ownerUserId
    && s.agentId === null && s.bindingId === null && s.backupBindingId === null
  );
}

export const coordinationSpecSchema = specFields.refine((s) => validReviewScope(s, s.ownerUserId));

// The service resolves the backup binding and verifies the approving owner's current membership.
export function coordinationReviewAllowed(
  spec: CoordinationSpec, approverUserId: string, backupUserId: string | null,
): boolean {
  return validReviewScope(spec, approverUserId)
    && (spec.backupBindingId === null ? backupUserId === null
      : !!backupUserId && backupUserId !== spec.executorUserId && backupUserId !== spec.reviewerUserId);
}

export const coordinationDeliverySchema = z.strictObject({
  result: label(2000), evidence: z.array(evidence).min(1), spentCents: cost,
});
export const coordinationDecisionSchema = z.strictObject({
  decision: z.enum(["accept", "return"]), reason, reviewerUserId: userId, decidedAt: timestamp,
});
export const coordinationWaitSchema = z.strictObject({
  dependency: label(500), responsibleUserId: userId, evidence, nextCheckinAt: timestamp, finalDeadlineAt: timestamp,
}).refine((w) => Date.parse(w.nextCheckinAt) <= Date.parse(w.finalDeadlineAt));
export const coordinationTakeoverSchema = z.strictObject({
  remaining: label(1000), unknown: label(1000), lastCheckpoint: label(500), evidence: z.array(evidence),
});
export const coordinationFollowUpSchema = z.strictObject({
  checkpointVersion: version, level: z.enum(["primary", "backup", "owner", "reviewer"]),
  recipientUserId: userId, purpose: label(200), createdAt: timestamp,
});

// Each proposal is a separately reviewable change to ONE existing board issue.
// A multi-card plan uses one command and idempotency key per selected issue.
export const coordinationCommandSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("bind"), expectedVersion: z.literal(0), ...binding })
    .refine((b) => !b.double || (b.role === "primary" && b.issueId === null && b.agentId === null)),
  z.strictObject({ action: z.literal("revokeBinding"), bindingId: id, expectedVersion: version }),
  z.strictObject({
    action: z.literal("addNote"), expectedVersion: z.literal(0), ...note,
    // Omit for legacy append, send null for an empty conversation, or name its latest visible note.
    previousNoteId: id.nullable().optional(),
  }).refine((n) => (n.agentId === null) === (n.bindingId === null)),
  z.strictObject({
    action: z.literal("proposeFact"), ...card, ...line, noteId: id, conversationId: id,
    fact: label(500), audienceUserIds: audience,
  }),
  z.strictObject({
    action: z.literal("reviewFact"), ...card, factId: id, factVersion: version,
    decision: z.enum(["verify", "return"]), reason,
  }),
  z.strictObject({
    action: z.literal("propose"), kind: coordinationKindSchema, issueId: id, goalId: id,
    expectedVersion: version.or(z.literal(0)), approverUserId: userId, expiresAt: timestamp,
    reason, spec: coordinationSpecSchema.nullable(), acknowledgeConflict: z.literal(true).optional(),
  }).refine((p) => (p.kind === "create") === (p.expectedVersion === 0)
    && (p.kind === "create" || p.kind === "modify") === (p.spec !== null)
    && (p.acknowledgeConflict === undefined || p.kind === "delete")
    && (!p.spec || validReviewScope(p.spec, p.approverUserId))),
  z.strictObject({
    action: z.literal("decideProposal"), proposalId: id, expectedVersion: version,
    digest, decision: z.enum(["approve", "return"]), reason,
  }),
  z.strictObject({ action: z.literal("claim"), ...card }),
  z.strictObject({ action: z.literal("transfer"), ...card, responderUserId: userId, reason }),
  z.strictObject({ action: z.literal("acceptTransfer"), ...request }),
  z.strictObject({ action: z.literal("declineTransfer"), ...request, reason }),
  z.strictObject({ action: z.literal("ask"), ...card, ...line, responderUserId: userId, question: label(500) }),
  z.strictObject({ action: z.literal("answer"), ...request, ...line, answer: label(500), evidence }),
  z.strictObject({ action: z.literal("verify"), ...request, ...line }),
  z.strictObject({ action: z.literal("resumeHelp"), ...request, ...line }),
  z.strictObject({ action: z.literal("wait"), ...card, wait: coordinationWaitSchema }),
  z.strictObject({ action: z.literal("resumeWait"), ...card, evidence }),
  z.strictObject({ action: z.literal("followUp"), ...card, ...coordinationFollowUpSchema.omit({ createdAt: true }).shape }),
  z.strictObject({ action: z.literal("takeover"), ...card, takeover: coordinationTakeoverSchema }),
  z.strictObject({
    action: z.literal("resume"), ...card, evidence, cancelRequestId: id.optional(), requestVersion: version.optional(),
    reassignStaleWait: z.literal(true).optional(),
  }).refine((r) => (r.cancelRequestId === undefined) === (r.requestVersion === undefined)
    && !(r.reassignStaleWait && r.cancelRequestId)),
  z.strictObject({ action: z.literal("submit"), ...card, delivery: coordinationDeliverySchema }),
  z.strictObject({ action: z.literal("review"), ...card, decision: coordinationDecisionSchema.shape.decision, reason }),
]);

export type CoordinationCommand = z.infer<typeof coordinationCommandSchema>;
export type CoordinationAction = CoordinationCommand["action"];
export type CoordinationBindingRole = z.infer<typeof coordinationBindingRoleSchema>;
export type CoordinationStatus = z.infer<typeof coordinationStatusSchema>;
export type CoordinationKind = z.infer<typeof coordinationKindSchema>;
export type CoordinationSpec = z.infer<typeof coordinationSpecSchema>;
export type CoordinationInput = z.infer<typeof coordinationInputSchema>;
export type CoordinationDelivery = z.infer<typeof coordinationDeliverySchema>;
export type CoordinationDecision = z.infer<typeof coordinationDecisionSchema>;
export type CoordinationWait = z.infer<typeof coordinationWaitSchema>;
export type CoordinationTakeover = z.infer<typeof coordinationTakeoverSchema>;
export type CoordinationFollowUp = z.infer<typeof coordinationFollowUpSchema>;

// Output projections are intentionally independent of database rows. In particular
// no generation, session identifier, private source id or receipt digest is public.
const entry = { id, version, createdAt: timestamp };
const actions = z.array(z.enum(coordinationCommandSchema.options.map((o) => o.shape.action.value)));
export const coordinationBindingSchema = z.strictObject({
  ...entry, ...binding, grantedByUserId: userId, revokedAt: timestamp.nullable(), canRevoke: z.boolean(),
}).refine((b) => !b.double || (b.role === "primary" && b.issueId === null && b.agentId !== null && b.revokedAt === null));
export const coordinationNoteSchema = z.strictObject({ ...entry, ...note });
export const coordinationFactSchema = z.strictObject({
  ...entry, issueId: id, cardVersion: version, ...line, fact: label(1200),
  authorUserId: userId, audienceUserIds: audience, status: z.enum(["pending", "verified", "returned"]),
  reviewedByUserId: userId.nullable(), reviewedAt: timestamp.nullable(), reason: reason.nullable(), canReview: z.boolean(),
  canReturn: z.boolean(),
});
export const coordinationRequestSchema = z.strictObject({
  ...entry, issueId: id, cardVersion: version, kind: z.enum(["transfer", "help"]),
  requesterUserId: userId, responderUserId: userId, lineId: line.lineId.nullable(), lineVersion: version.nullable(),
  status: z.enum(["pending", "accepted", "declined", "answered", "verified", "resumed", "cancelled"]),
  hasPendingConflict: z.boolean(), canCancel: z.boolean(),
  question: label(500), answer: label(500).nullable(), evidence: evidence.nullable(),
  answeredAt: timestamp.nullable(), verifiedAt: timestamp.nullable(), resumedAt: timestamp.nullable(), actions,
});
export const coordinationImpactSchema = z.strictObject({
  goalUpdatedAt: timestamp, issueUpdatedAt: timestamp, dependencies: z.array(id), blockers: z.array(id),
  quoteVersion: version.nullable(), quoteFinalized: z.boolean().nullable(), spentCents: cost,
  inFlight: z.boolean(), executedActions: z.number().int().nonnegative(), hasPendingConflict: z.boolean(),
});
export const coordinationProposalSchema = z.strictObject({
  ...entry, issueId: id, goalId: id, kind: coordinationKindSchema, expectedVersion: version.or(z.literal(0)),
  issueVersion: z.number().int().nonnegative(), proposerUserId: userId, approverUserId: userId,
  beforeSpec: coordinationSpecSchema.nullable(), spec: coordinationSpecSchema.nullable(),
  impact: coordinationImpactSchema, digest, reason, expiresAt: timestamp,
  status: z.enum(["pending", "approved", "returned", "expired", "superseded"]),
  decidedAt: timestamp.nullable(), decisionReason: reason.nullable(), canDecide: z.boolean(),
  canReturn: z.boolean(), blocksResubmission: z.boolean(),
});
export const coordinationCardSchema = z.strictObject({
  ...entry, issueId: id, goalId: id, status: coordinationStatusSchema, executorUserId: userId,
  ownerUserId: userId, reviewerUserId: userId, claimedAt: timestamp.nullable(), lastProgressAt: timestamp.nullable(),
  nextCheckinAt: timestamp, finalDeadlineAt: timestamp, actions, managementOnly: z.boolean(),
});
export const coordinationHistorySchema = z.strictObject({
  id, cardVersion: version, actorUserId: userId, createdAt: timestamp,
  delivery: coordinationDeliverySchema.nullable(), decision: coordinationDecisionSchema.nullable(),
});
export const coordinationCardDetailSchema = coordinationCardSchema.extend({
  accessExpiresAt: timestamp.nullable(),
  spentBaselineCents: cost, hasPendingConflict: z.boolean(),
  spec: coordinationSpecSchema, delivery: coordinationDeliverySchema.nullable(),
  firstDecision: coordinationDecisionSchema.nullable(), decision: coordinationDecisionSchema.nullable(),
  history: z.array(coordinationHistorySchema), wait: coordinationWaitSchema.nullable(),
  takeover: coordinationTakeoverSchema.nullable(), pausedFrom: coordinationStatusSchema.nullable(),
  followUps: z.array(coordinationFollowUpSchema), requests: z.array(coordinationRequestSchema),
  facts: z.array(coordinationFactSchema), proposals: z.array(coordinationProposalSchema),
  blockers: z.array(id),
});
export const coordinationItemSchema = z.strictObject({
  issueId: id, kind: z.enum(["claim", "execute", "transfer", "help", "verify", "resume", "wait",
    "followUp", "review", "approval", "fact", "takeover", "complete"]),
  targetId: id, dueAt: timestamp.nullable(),
});
export const coordinationBoardSchema = z.strictObject({
  companyId: id, userId, viewerRevision: coordinationRevisionSchema,
  accessExpiresAt: timestamp.nullable(),
  roles: z.array(z.enum(["owner", "supervisor", "employee", "admin"])),
  canBind: z.boolean(), canPropose: z.boolean(),
  members: z.array(z.strictObject({ userId, name: z.string(), canApprove: z.boolean() })),
  agents: z.array(z.strictObject({ id, name: z.string() })),
  goals: z.array(z.strictObject({ id, title: z.string(), status: z.string() })),
  bindingIssues: z.array(z.strictObject({ id, identifier: z.string().nullable(), title: z.string() })),
  issues: z.array(z.strictObject({
    id, identifier: z.string().nullable(), title: z.string(), goalId: id.nullable(),
    quoteLines: z.array(z.strictObject({ id, lineNo: version, version })).nullable(),
    quoteFinalized: z.boolean().nullable(),
  })),
  bindings: z.array(coordinationBindingSchema), cards: z.array(coordinationCardSchema),
  proposals: z.array(coordinationProposalSchema), todo: z.array(coordinationItemSchema), waiting: z.array(coordinationItemSchema),
});
export const coordinationWriteResultSchema = z.strictObject({
  board: coordinationBoardSchema, receipt: z.strictObject({ id, replayed: z.boolean() }),
});

export type CoordinationBinding = z.infer<typeof coordinationBindingSchema>;
export type CoordinationNote = z.infer<typeof coordinationNoteSchema>;
export type CoordinationFact = z.infer<typeof coordinationFactSchema>;
export type CoordinationRequest = z.infer<typeof coordinationRequestSchema>;
export type CoordinationImpact = z.infer<typeof coordinationImpactSchema>;
export type CoordinationProposal = z.infer<typeof coordinationProposalSchema>;
export type CoordinationCard = z.infer<typeof coordinationCardSchema>;
export type CoordinationHistory = z.infer<typeof coordinationHistorySchema>;
export type CoordinationCardDetail = z.infer<typeof coordinationCardDetailSchema>;
export type CoordinationItem = z.infer<typeof coordinationItemSchema>;
export type CoordinationBoard = z.infer<typeof coordinationBoardSchema>;
export type CoordinationWriteResult = z.infer<typeof coordinationWriteResultSchema>;
