import { describe, expect, it } from "vitest";
import { assistantPackageContents } from "./assistant-artifact.js";
import {
  assistantHandoffBoardSchema, assistantHandoffCommandSchema, assistantHandoffWriteResultSchema,
} from "./assistant-handoffs.js";

const companyId = "aa000000-0000-4000-8000-000000000001";
const issueId = "aa000000-0000-4000-8000-000000000002";
const handoffId = "aa000000-0000-4000-8000-000000000003";
const delegationId = "aa000000-0000-4000-8000-000000000004";
const expiresAt = "2026-12-23T09:30:00.000Z";
const packageDigest = "a".repeat(64);
const artifactDigest = "b".repeat(64);
const selection = { template: "csv_import" as const, checks: ["headers"] };
const pack = { ...assistantPackageContents({ ...selection, delegationId, expiresAt }), packageDigest };
const artifact = {
  version: 1, delegationId, packageDigest, fileName: "candidate.txt", content: "核对表头。",
  toolName: "工具", toolVersion: "1", evidence: ["未测试"],
};
const card = { issueId, expectedVersion: 4 };
const target = { handoffId, handoffVersion: 2 };
const pending = {
  id: handoffId, version: 1, mine: true, expiresAt, status: "pending", issueId, cardVersion: 4,
  selection, delegationId, packageDigest, artifact: null, artifactDigest: null,
};
const imported = { ...pending, status: "imported", version: 2, artifact, artifactDigest };
const board = {
  companyId, userId: "member", viewerRevision: "c".repeat(64), accessExpiresAt: expiresAt,
  enabled: true, canManage: false, handoffs: [pending],
};

describe("manual assistant handoffs", () => {
  it("only accepts versioned actions and bounded public selections", () => {
    const accepts = (input: unknown) => assistantHandoffCommandSchema.safeParse(input).success;
    const issue = { action: "issue", ...card, selection, ttlMinutes: 60 };
    expect(accepts(issue)).toBe(true);
    for (const extra of [{ ttlMinutes: 61 }, { ttlMinutes: 0 }, { userId: "member" }, { task: "说明" },
      { selection: { ...selection, checks: ["batches"] } }, { selection: { ...selection, checks: ["rows", "rows"] } },
    ]) expect(accepts({ ...issue, ...extra })).toBe(false);
    const upload = { action: "import", ...card, ...target, raw: JSON.stringify(artifact) };
    expect(accepts(upload)).toBe(true);
    expect(accepts({ ...upload, raw: artifact })).toBe(false);
    expect(accepts({ ...upload, raw: upload.raw.replace("{", '{"version":1,') })).toBe(false);
    for (const action of ["confirm", "reject"]) {
      expect(accepts({ action, ...card, ...target, artifactDigest })).toBe(true);
      expect(accepts({ action, ...card, ...target })).toBe(false);
    }
    expect(accepts({ action: "revoke", ...target })).toBe(true);
    expect(accepts({ action: "revoke", ...target, ...card })).toBe(false);
  });

  it("limits candidate disclosure to a current, bounded projection", () => {
    const accepts = (row: unknown, options = {}) =>
      assistantHandoffBoardSchema.safeParse({ ...board, handoffs: [row], ...options }).success;
    expect(accepts(imported)).toBe(true);
    expect(accepts({ ...imported, status: "confirmed" }, { canManage: true })).toBe(true);
    for (const status of ["pending", "expired", "invalid", "revoked", "rejected"]) {
      expect(accepts({ ...imported, status })).toBe(false);
    }
    expect(accepts({ ...imported, artifact: { ...artifact, packageDigest: artifactDigest } })).toBe(false);
    expect(accepts(imported, { enabled: false })).toBe(false);
    expect(accepts(imported, { accessExpiresAt: null })).toBe(false);
    expect(accepts(imported, { accessExpiresAt: "2026-12-23T09:30:00.001Z" })).toBe(false);
    expect(accepts(imported, { handoffs: [imported, imported] })).toBe(false);
  });

  it("keeps other sessions and owners on a status-only revocation path", () => {
    const row = {
      ...pending, mine: false, issueId: null, cardVersion: null, selection: null,
      delegationId: null, packageDigest: null,
    };
    const accepts = (input: unknown, canManage = true) => assistantHandoffBoardSchema.safeParse({
      ...board, canManage, enabled: false, accessExpiresAt: null, handoffs: [input],
    }).success;
    expect(accepts(row)).toBe(true);
    expect(accepts(row, false)).toBe(false);
    expect(accepts({ ...row, mine: true, status: "invalid" }, false)).toBe(true);
    for (const leak of [{ issueId }, { selection }, { delegationId }, { packageDigest }, { artifact }, { artifactDigest }]) {
      expect(accepts({ ...row, ...leak })).toBe(false);
    }
  });

  it("allows recovery only for the same pending package, even on a replay", () => {
    const result = {
      board, receipt: { id: "aa000000-0000-4000-8000-000000000005", replayed: true }, package: pack,
    };
    const accepts = (data: unknown) => assistantHandoffWriteResultSchema.safeParse(data).success;
    expect(accepts(result)).toBe(true);
    expect(accepts({ ...result, package: { ...pack, packageDigest: artifactDigest } })).toBe(false);
    expect(accepts({ ...result, package: { ...pack, issueId } })).toBe(false);
    expect(accepts({ ...result, board: { ...board, handoffs: [imported] } })).toBe(false);
    expect(accepts({ ...result, board: { ...board, handoffs: [imported] }, package: null })).toBe(true);
  });
});
