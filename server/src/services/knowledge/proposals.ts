import type { knowledgeCandidates } from "@paperclipai/db";
import type { KnowledgeCommand } from "@paperclipai/shared";
import { conflict, unprocessable } from "../../errors.js";
import { assertVersion, invisible } from "../coordination/context.js";
import type { KnowledgeContext } from "./context.js";
import type { SignedSource } from "./sources.js";
import { normalizeKnowledgeScope, type KnowledgeRuleVersion } from "./scope.js";

type Propose = Extract<KnowledgeCommand, { action: "propose" }>;
type Review = Extract<KnowledgeCommand, { action: "approve" | "reject" | "withdraw" }>;
type Actor = Pick<KnowledgeContext, "companyId" | "quoteId" | "userId" | "generation" | "role">;
export type Candidate = typeof knowledgeCandidates.$inferSelect;

function requireVerification(command: Propose | Extract<Review, { action: "approve" }>) {
  if (command.evidenceVerified !== true || command.boundaryVerified !== true) {
    throw unprocessable("请核实签验依据和规则边界");
  }
}

// Only server-bound selectors and evidence references may cross into a proposal.
// The signed line fixes the product and unit. Other quantity bands remain valid.
export function proposalValues(actor: Actor, command: Propose, source: SignedSource) {
  if (actor.role === "viewer" || command.quoteId !== actor.quoteId || source.quoteId !== actor.quoteId ||
      source.lineId !== command.lineId || source.lineVersion !== command.lineVersion) throw invisible();
  requireVerification(command);
  return {
    companyId: actor.companyId, quoteId: actor.quoteId, lineId: source.lineId, lineVersion: source.lineVersion,
    evidenceVersionDigest: source.evidenceVersionDigest, evidenceDigest: source.evidenceDigest,
    proposerUserId: actor.userId, proposerGeneration: actor.generation,
    product: source.product, unit: source.unit,
    customerDigest: command.customerScope === "all" ? null : source.customer,
    minQuantity: command.minQuantity, maxQuantity: command.maxQuantity, outcome: command.outcome,
    effectiveFrom: new Date(command.effectiveFrom),
    effectiveUntil: command.effectiveUntil === null ? null : new Date(command.effectiveUntil),
    supersedesVersionId: command.supersedesVersionId,
  } satisfies typeof knowledgeCandidates.$inferInsert;
}

export function reviewStatus(actor: Actor, command: Review, candidate: Candidate) {
  if (actor.role === "viewer" || command.quoteId !== actor.quoteId || candidate.companyId !== actor.companyId ||
      candidate.quoteId !== actor.quoteId || candidate.id !== command.candidateId) throw invisible();
  const mine = candidate.proposerUserId === actor.userId;
  if (command.action === "withdraw") {
    if (!mine || actor.generation !== candidate.proposerGeneration) throw invisible();
  } else if (actor.role !== "owner" || mine) {
    // A changed generation never makes a proposal eligible for self-review.
    throw invisible();
  }
  assertVersion(candidate.version, command.expectedVersion);
  if (candidate.status !== "pending" || candidate.version !== 1) throw conflict("该提案已经处理");
  if (command.action === "approve") {
    requireVerification(command);
    return "approved";
  }
  return command.action === "reject" ? "rejected" : "withdrawn";
}

export function verifyBasis(candidate: Candidate, source: SignedSource) {
  if (candidate.quoteId !== source.quoteId || candidate.lineId !== source.lineId ||
      candidate.lineVersion !== source.lineVersion || candidate.evidenceVersionDigest !== source.evidenceVersionDigest ||
      candidate.evidenceDigest !== source.evidenceDigest || candidate.product !== source.product ||
      candidate.unit !== source.unit || (candidate.customerDigest !== null && candidate.customerDigest !== source.customer)) {
    throw conflict("签验依据已变化，请重新提案");
  }
}

// knownFrom here is only the database instant for a dry run. The trigger stamps
// the actual immutable version on approval, never from a client-supplied clock.
export function proposedRule(row: ReturnType<typeof proposalValues>, now: Date): Omit<KnowledgeRuleVersion, "versionId"> {
  if (row.minQuantity < 1 || row.maxQuantity > 2147483647 ||
      (row.outcome !== "allow" && row.outcome !== "hold") ||
      !row.product || !row.unit || (row.customerDigest !== null && !/^[0-9a-f]{64}$/.test(row.customerDigest)) ||
      (row.effectiveUntil !== null && row.effectiveFrom >= row.effectiveUntil)) {
    throw unprocessable("请检查规则范围、结论和生效时间");
  }
  return {
    companyId: row.companyId, ruleType: "purchase_commitment", authority: 2,
    scope: normalizeKnowledgeScope({
      domain: "procurement", product: row.product, unit: row.unit, customer: row.customerDigest, region: null,
      minQuantity: row.minQuantity, maxQuantity: row.maxQuantity,
    }),
    conclusion: { outcome: row.outcome }, supersedesVersionId: row.supersedesVersionId,
    effectiveFrom: row.effectiveFrom.toISOString(), effectiveUntil: row.effectiveUntil?.toISOString() ?? null,
    knownFrom: now.toISOString(), knownUntil: null,
  };
}
