import { z } from "zod";
import { coordinationIdempotencyKeySchema, coordinationRevisionSchema } from "./coordination.js";

export const knowledgeIdempotencyKeySchema = coordinationIdempotencyKeySchema;
export const knowledgeRevisionSchema = coordinationRevisionSchema;
export const KNOWLEDGE_PREVIEW_MAX_AGE_MS = 5 * 60 * 1000;

const id = z.string().uuid().toLowerCase();
const positiveInt = z.number().int().min(1).max(2147483647);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
// The storage contract preserves milliseconds. Reject finer precision instead
// of silently rounding a boundary into or out of a half-open interval.
const instant = z.string().datetime().regex(/^(?!0000)\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/);
const line = { quoteId: id, lineId: id, lineVersion: positiveInt };
const quantityBand = { minQuantity: positiveInt, maxQuantity: positiveInt };
const terms = {
  customerScope: z.enum(["source", "all"]),
  ...quantityBand,
  outcome: z.enum(["allow", "hold"]),
  effectiveFrom: instant,
  effectiveUntil: instant.nullable(),
  supersedesVersionId: id.nullable(),
};

function validBand(value: { minQuantity: number; maxQuantity: number }) {
  return value.minQuantity <= value.maxQuantity;
}

function validTerms(value: z.infer<z.ZodObject<typeof terms>>) {
  return validBand(value) && (value.effectiveUntil === null ||
    Date.parse(value.effectiveFrom) < Date.parse(value.effectiveUntil));
}

// The server derives all selectors and evidence from the signed P1 line.
// Both the evidence label and its version can contain private free text.
export const knowledgeSourceSchema = z.strictObject({ ...line, evidenceVersionDigest: digest, evidenceDigest: digest });
export const knowledgeLineSchema = knowledgeSourceSchema.extend({ lineNo: positiveInt, quantity: positiveInt });

const verified = { evidenceVerified: z.literal(true), boundaryVerified: z.literal(true) };
const pending = { quoteId: id, candidateId: id, expectedVersion: z.literal(1) };
export const knowledgeCommandSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("propose"), ...line, ...terms, ...verified }).refine(validTerms),
  z.strictObject({ action: z.literal("approve"), ...pending, ...verified }),
  z.strictObject({ action: z.literal("reject"), ...pending }),
  z.strictObject({ action: z.literal("withdraw"), ...pending }),
  z.strictObject({ action: z.literal("revoke"), quoteId: id, versionId: id, expectedVersion: z.literal(2) }),
  z.strictObject({ action: z.literal("confirm"), ...line, previewedAt: instant, previewDigest: digest }),
]);

export const knowledgeReceiptSchema = z.strictObject({
  id, targetId: id, version: positiveInt.max(3), replayed: z.boolean(),
});

const rule = { id, source: knowledgeSourceSchema, ...terms };
export const knowledgeCandidateSchema = z.strictObject({
  ...rule, status: z.enum(["pending", "approved", "rejected", "withdrawn"]),
  version: z.union([z.literal(1), z.literal(2)]), createdAt: instant, decidedAt: instant.nullable(),
  mine: z.boolean(), canReview: z.boolean(), canWithdraw: z.boolean(),
}).refine(validTerms).refine((item) => item.status === "pending"
  ? item.version === 1 && item.decidedAt === null && !(item.mine ? item.canReview : item.canWithdraw)
  : item.version === 2 && item.decidedAt !== null && !item.canReview && !item.canWithdraw);

export const knowledgeVersionSchema = z.strictObject({
  ...rule, knownFrom: instant, knownUntil: instant.nullable(), canRevoke: z.boolean(),
}).refine(validTerms).refine((item) => item.knownUntil === null ||
  (!item.canRevoke && Date.parse(item.knownFrom) < Date.parse(item.knownUntil)));

const asOf = { effectiveAt: instant, knownAt: instant };
export const knowledgePreviewInputSchema = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("current"), ...line }),
  z.strictObject({ mode: z.literal("historical"), ...line, ...asOf }),
]);

// Matches the resolver's maximum complete graph for one company, type and pair of instants.
const versionLimit = 1024;
const versionIds = z.array(id).max(versionLimit).refine((ids) => ids.length === new Set(ids).size);
export const knowledgeConflictSchema = z.strictObject({
  ...quantityBand, versions: z.array(knowledgeVersionSchema).min(2).max(versionLimit),
}).refine(validBand).refine(({ versions, minQuantity, maxQuantity }) =>
  new Set(versions.map((v) => v.outcome)).size === 2 &&
  versions.every((v) => v.minQuantity <= minQuantity && maxQuantity <= v.maxQuantity));

const resolution = {
  ...asOf, status: z.enum(["allow", "hold", "conflict", "none", "manual"]),
  versionIds, conflict: knowledgeConflictSchema.nullable(),
};
function validResolution(value: z.infer<z.ZodObject<typeof resolution>>) {
  const { status, conflict, versionIds: ids } = value;
  if (status === "conflict") {
    if (!conflict) return false;
    const versions = new Set(conflict.versions.map((v) => v.id));
    return versions.size === conflict.versions.length && versions.size === ids.length &&
      ids.every((versionId) => versions.has(versionId));
  }
  return conflict === null && (status === "none" || status === "manual" ? ids.length === 0 : ids.length > 0);
}
export const knowledgeResolutionSchema = z.strictObject(resolution).refine(validResolution);

const viewer = { companyId: id, viewerRevision: knowledgeRevisionSchema, accessExpiresAt: instant.nullable() };
export const knowledgePreviewSchema = z.strictObject({
  ...viewer, source: knowledgeSourceSchema, ...resolution,
  mode: z.enum(["current", "historical"]), previewedAt: instant, previewDigest: digest.nullable(),
}).refine(validResolution).refine(({ mode, status, previewDigest, previewedAt, effectiveAt, knownAt }) => {
  const now = Date.parse(previewedAt);
  if (mode === "historical") {
    return previewDigest === null && Date.parse(effectiveAt) <= now && Date.parse(knownAt) <= now;
  }
  return Date.parse(effectiveAt) === now && Date.parse(knownAt) === now &&
    (previewDigest === null || status === "allow");
});

// An immutable allow decision is distinct from a replay at that business
// instant under today's knowledge. Hidden versions require manual review.
export const knowledgeDecisionSchema = z.strictObject({
  id, source: knowledgeSourceSchema, ...asOf, versionIds,
  reassessment: knowledgeResolutionSchema, impact: z.enum(["unchanged", "changed", "manual"]),
}).refine(({ effectiveAt, knownAt, versionIds: original, reassessment, impact }) => {
  if (Date.parse(reassessment.effectiveAt) !== Date.parse(effectiveAt) ||
      Date.parse(reassessment.knownAt) < Date.parse(knownAt)) return false;
  if (reassessment.status === "manual") return impact === "manual";
  if (!original.length) return false;
  const current = new Set(reassessment.versionIds);
  const same = reassessment.status === "allow" && current.size === original.length &&
    original.every((versionId) => current.has(versionId));
  return impact === (same ? "unchanged" : "changed");
});

export const knowledgeBoardSchema = z.strictObject({
  ...viewer, issueId: id, quoteId: id, quoteVersion: positiveInt, canManage: z.boolean(),
  lines: z.array(knowledgeLineSchema),
  candidates: z.array(knowledgeCandidateSchema), moreCandidates: z.boolean(),
  versions: z.array(knowledgeVersionSchema), moreVersions: z.boolean(),
  decisions: z.array(knowledgeDecisionSchema), moreDecisions: z.boolean(),
}).refine((board) => board.lines.every((item) => item.quoteId === board.quoteId) &&
  board.decisions.every((item) => item.source.quoteId === board.quoteId) &&
  (board.canManage || (!board.decisions.length && !board.moreDecisions &&
    board.versions.every((item) => item.source.quoteId === board.quoteId && !item.canRevoke) &&
    board.candidates.every((item) => item.mine && item.source.quoteId === board.quoteId))));

export type KnowledgeSource = z.infer<typeof knowledgeSourceSchema>;
export type KnowledgeLine = z.infer<typeof knowledgeLineSchema>;
export type KnowledgeCommand = z.infer<typeof knowledgeCommandSchema>;
export type KnowledgeReceipt = z.infer<typeof knowledgeReceiptSchema>;
export type KnowledgeCandidate = z.infer<typeof knowledgeCandidateSchema>;
export type KnowledgeVersion = z.infer<typeof knowledgeVersionSchema>;
export type KnowledgePreviewInput = z.infer<typeof knowledgePreviewInputSchema>;
export type KnowledgeConflict = z.infer<typeof knowledgeConflictSchema>;
export type KnowledgeResolution = z.infer<typeof knowledgeResolutionSchema>;
export type KnowledgePreview = z.infer<typeof knowledgePreviewSchema>;
export type KnowledgeDecision = z.infer<typeof knowledgeDecisionSchema>;
export type KnowledgeBoard = z.infer<typeof knowledgeBoardSchema>;
