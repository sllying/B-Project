import { createHash } from "node:crypto";
import { z } from "zod";
import { receiptFingerprint } from "../receipt-fingerprint.js";

// Same private evidence protocol as execution/operator-input. Evidence is verified
// outside the service by the operator. No documents, free text or credentials.
const id = z.uuid().lowercase();
const human = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,254}$/)
  .refine(value => !["local-board", "board", "system", "constructor", "prototype"].includes(value));
const proof = z.string().regex(/^[0-9a-f]{64}$/).refine(value => !/^([a-f0-9])\1+$/.test(value));
const instant = z.iso.datetime({ precision: 3 }).refine(value => !value.startsWith("0000")
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
const approval = {
  schemaVersion: z.literal(1), operationId: id, companyId: id, issuerUserId: human, ownerUserId: human,
  issuedAt: instant, expiresAt: instant, evidenceHash: proof, ownerApprovalHash: proof,
};

export const operatorInputSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...approval, kind: z.literal("close"), subscriptionId: id, effectiveAt: instant,
    readOnlyUntil: instant, retainUntil: instant, backupRotateAt: instant,
    pointsPolicy: z.literal("manual_review"), handoffUserId: human,
  }),
  z.strictObject({ ...approval, kind: z.literal("suspend"), targetUserId: human, targetGeneration: id }),
]).refine(c => c.issuerUserId !== c.ownerUserId && c.evidenceHash !== c.ownerApprovalHash && c.issuedAt < c.expiresAt
  && (c.kind === "close"
    ? c.handoffUserId === c.ownerUserId && c.subscriptionId !== c.operationId
      && c.effectiveAt < c.expiresAt && c.effectiveAt < c.readOnlyUntil && c.issuedAt < c.readOnlyUntil
      && c.readOnlyUntil <= c.retainUntil && c.retainUntil <= c.backupRotateAt
    : c.targetUserId !== c.issuerUserId && c.targetUserId !== c.ownerUserId));

export type OperatorInput = z.infer<typeof operatorInputSchema>;
export const operatorLineLimit = 65536;

export function parseOperatorLine(line: string) {
  if (Buffer.byteLength(line) > operatorLineLimit || /[^\x20-\x7e]/.test(line)) throw new Error("input");
  const raw: unknown = JSON.parse(line);
  if (JSON.stringify(raw) !== line) throw new Error("input");
  const input = operatorInputSchema.parse(raw);
  return {
    input, payloadHash: receiptFingerprint(input),
    approvedHash: createHash("sha256").update(line, "utf8").digest("hex"),
  };
}
export type OperatorRecord = ReturnType<typeof parseOperatorLine>;

export function previewOperation(c: OperatorInput) {
  const base = {
    companyId: c.companyId, operationId: c.operationId, kind: c.kind, issuedAt: c.issuedAt, expiresAt: c.expiresAt,
    evidenceHash: c.evidenceHash, ownerApprovalHash: c.ownerApprovalHash,
    issuerDigest: receiptFingerprint(c.issuerUserId), ownerDigest: receiptFingerprint(c.ownerUserId),
  };
  if (c.kind === "suspend") return { ...base, targetDigest: receiptFingerprint(c.targetUserId),
    generationDigest: receiptFingerprint(c.targetGeneration), access: "suspended" };
  return {
    ...base, subscriptionId: c.subscriptionId, effectiveAt: c.effectiveAt, readOnlyUntil: c.readOnlyUntil,
    retainUntil: c.retainUntil, backupRotateAt: c.backupRotateAt, pointsPolicy: c.pointsPolicy,
    handoff: "approving_owner", deletion: "separate_approval_required",
  };
}
