import { describe, expect, it } from "vitest";
import {
  knowledgeBoardSchema, knowledgeCommandSchema, knowledgeDecisionSchema, knowledgePreviewInputSchema,
  knowledgePreviewSchema, knowledgeReceiptSchema, knowledgeResolutionSchema, knowledgeVersionSchema,
} from "./knowledge.js";

const id = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const digest = "f".repeat(64);
const start = "2028-02-29T00:00:00Z";
const end = "2028-02-29T00:00:00.001Z";
const line = { quoteId: id, lineId: other, lineVersion: 3 };
const source = { ...line, evidenceVersionDigest: digest, evidenceDigest: digest };
const terms = {
  customerScope: "source", minQuantity: 1, maxQuantity: 2147483647, outcome: "allow",
  effectiveFrom: start, effectiveUntil: end, supersedesVersionId: null,
};
const verified = { evidenceVerified: true, boundaryVerified: true };
const proposal = { action: "propose", ...line, ...terms, ...verified };
const version = { id, source, ...terms, knownFrom: start, knownUntil: null, canRevoke: false };
const viewer = { companyId: id, viewerRevision: digest, accessExpiresAt: null };
const asOf = { effectiveAt: start, knownAt: start };
const allow = { ...asOf, status: "allow", versionIds: [id], conflict: null };
const preview = { ...viewer, source, ...allow, mode: "current", previewedAt: start, previewDigest: digest };
const valid = (command: unknown) => knowledgeCommandSchema.safeParse(command).success;

describe("purchase commitment contracts", () => {
  it("accepts closed quantity bands and nonempty UTC business windows at database precision", () => {
    expect(valid(proposal)).toBe(true);
    expect(valid({ ...proposal, customerScope: "all", minQuantity: 2147483647, effectiveUntil: null })).toBe(true);
    for (const change of [
      { minQuantity: 0 }, { minQuantity: 2, maxQuantity: 1 }, { maxQuantity: 2147483648 }, { minQuantity: 1.1 },
      { effectiveUntil: start }, { effectiveFrom: end, effectiveUntil: start }, { effectiveUntil: "2027-02-29T00:00:00Z" },
      { effectiveFrom: "2028-02-28T16:00:00-08:00" }, { effectiveUntil: "2028-02-29T00:00:00.0001Z" },
    ]) expect(valid({ ...proposal, ...change })).toBe(false);
  });

  it("rejects supplied selectors, authority, clocks, evidence, pricing and free text", () => {
    for (const field of [
      "sku", "product", "unit", "quantity", "customer", "customerDigest", "region", "ruleType", "authority",
      "knownFrom", "knownUntil", "evidence", "evidenceDigest", "source", "price", "reason", "proposerUserId",
    ]) expect(valid({ ...proposal, [field]: "untrusted" })).toBe(false);
    expect(valid({ ...proposal, outcome: "pay" })).toBe(false);
    expect(valid({ ...proposal, evidenceVerified: false })).toBe(false);
    expect(valid({ ...proposal, boundaryVerified: false })).toBe(false);
  });

  it("binds reviews to pending proposals and revocations to published versions", () => {
    const pending = { quoteId: id, candidateId: other, expectedVersion: 1 };
    const approve = { action: "approve", ...pending };
    expect(valid(approve)).toBe(false);
    expect(valid({ ...approve, ...verified })).toBe(true);
    for (const action of ["reject", "withdraw"]) {
      expect(valid({ ...pending, action })).toBe(true);
      expect(valid({ ...pending, action, expectedVersion: 2 })).toBe(false);
    }
    const revoke = { action: "revoke", quoteId: id, versionId: other, expectedVersion: 2 };
    expect(valid(revoke)).toBe(true);
    expect(valid({ ...revoke, knownUntil: start })).toBe(false);
    expect(knowledgeVersionSchema.safeParse({ ...version, knownUntil: end, canRevoke: true }).success).toBe(false);
  });

  it("keeps historical clocks read-only and allows a digest only for a current positive check", () => {
    const current = { ...line, mode: "current" };
    const historical = { ...line, mode: "historical", ...asOf };
    expect(knowledgePreviewInputSchema.parse(current)).toEqual(current);
    expect(knowledgePreviewInputSchema.parse(historical)).toEqual(historical);
    expect(knowledgePreviewInputSchema.safeParse({ ...current, ...asOf }).success).toBe(false);
    expect(knowledgePreviewInputSchema.safeParse({ ...historical, knownAt: undefined }).success).toBe(false);
    expect(knowledgePreviewSchema.parse(preview)).toEqual(preview);
    expect(knowledgePreviewSchema.safeParse({ ...preview, mode: "historical" }).success).toBe(false);
    expect(knowledgePreviewSchema.safeParse({ ...preview, previewedAt: end }).success).toBe(false);
    const replay = { ...preview, mode: "historical", previewDigest: null };
    expect(knowledgePreviewSchema.parse(replay)).toEqual(replay);
    expect(knowledgePreviewSchema.safeParse({ ...replay, knownAt: end }).success).toBe(false);
    expect(knowledgePreviewSchema.safeParse({ ...preview, status: "hold" }).success).toBe(false);
    expect(knowledgePreviewSchema.safeParse({ ...preview, versionIds: [] }).success).toBe(false);
    const confirm = { action: "confirm", ...line, previewedAt: start, previewDigest: digest };
    expect(valid(confirm)).toBe(true);
    expect(valid({ ...confirm, ...asOf })).toBe(false);
    expect(valid({ ...confirm, previewDigest: digest.slice(1) })).toBe(false);
    expect(knowledgeReceiptSchema.safeParse({ id, targetId: other, version: 1, replayed: true, source }).success).toBe(false);
  });

  it("requires the conflict card to cover exactly the competing versions", () => {
    const hold = { ...version, id: other, outcome: "hold", minQuantity: 80, maxQuantity: 150 };
    const conflict = { minQuantity: 80, maxQuantity: 100, versions: [{ ...version, maxQuantity: 100 }, hold] };
    const result = { ...asOf, status: "conflict", versionIds: [other, id], conflict };
    expect(knowledgeResolutionSchema.parse(result)).toEqual(result);
    expect(knowledgeResolutionSchema.safeParse({ ...result, versionIds: [id] }).success).toBe(false);
    expect(knowledgeResolutionSchema.safeParse({ ...result, conflict: null }).success).toBe(false);
    expect(knowledgeResolutionSchema.safeParse({ ...result, conflict: { ...conflict, maxQuantity: 101 } }).success).toBe(false);
    expect(knowledgeResolutionSchema.safeParse({ ...result, status: "allow" }).success).toBe(false);
    expect(knowledgeResolutionSchema.safeParse({ ...allow, status: "manual" }).success).toBe(false);
  });

  it("compares the original decision with later knowledge at the same business instant", () => {
    const reassessment = { ...allow, knownAt: end, versionIds: [other] };
    const decision = { id, source, ...asOf, versionIds: [id], reassessment, impact: "changed" };
    expect(knowledgeDecisionSchema.parse(decision)).toEqual(decision);
    expect(knowledgeDecisionSchema.safeParse({ ...decision, impact: "unchanged" }).success).toBe(false);
    expect(knowledgeDecisionSchema.safeParse({
      ...decision, knownAt: end, reassessment: { ...reassessment, knownAt: start },
    }).success).toBe(false);
    expect(knowledgeDecisionSchema.safeParse({ ...decision, reassessment: { ...reassessment, effectiveAt: end } }).success).toBe(false);
    expect(knowledgeDecisionSchema.safeParse({
      ...decision, versionIds: [], impact: "manual", reassessment: { ...reassessment, status: "manual", versionIds: [] },
    }).success).toBe(true);
  });

  it("restricts the non-owner board to the caller's source and excludes raw evidence", () => {
    const candidate = {
      ...terms, id, source, status: "pending", version: 1, createdAt: start, decidedAt: null,
      mine: true, canReview: false, canWithdraw: true,
    };
    const board = {
      ...viewer, quoteId: id, quoteVersion: 1, issueId: other, canManage: false, lines: [{ ...source, lineNo: 1, quantity: 2 }],
      candidates: [candidate], versions: [], decisions: [], moreCandidates: false, moreVersions: false, moreDecisions: false,
    };
    expect(knowledgeBoardSchema.parse(board)).toEqual(board);
    for (const change of [
      { mine: false, canWithdraw: false }, { canReview: true },
      { source: { ...source, quoteId: other } }, { source: { ...source, evidenceVersion: "private" } },
    ]) expect(knowledgeBoardSchema.safeParse({ ...board, candidates: [{ ...candidate, ...change }] }).success).toBe(false);
    expect(knowledgeBoardSchema.safeParse({ ...board, moreDecisions: true }).success).toBe(false);
  });
});
