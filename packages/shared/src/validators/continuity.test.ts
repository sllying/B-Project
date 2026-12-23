import { describe, expect, it } from "vitest";
import {
  CONTINUITY_MAX_BYTES, CONTINUITY_MAX_FILES, CONTINUITY_MAX_ITEMS, CONTINUITY_PAGE_SIZE,
  continuityBoardSchema, continuityCatalogInputSchema, continuityCatalogSchema, continuityManifestFileSchema,
  continuityManifestSchema, continuitySnapshotInputSchema, continuitySnapshotSchema,
} from "./continuity.js";

const companyId = "00000000-0000-4000-8000-000000000001";
const id = "aaaaaaaa-0000-4000-8000-000000000002";
const version = "a".repeat(64);
const viewer = {
  companyId, userId: "member", viewerRevision: "b".repeat(64), accessExpiresAt: "2030-01-01T00:01:00Z",
};
const selection = { kind: "issue", items: [{ id, version }] };
const asOf = "2030-01-01T00:00:00Z";
const policy = {
  state: "active", effectiveAt: null, readOnlyUntil: null, retainUntil: null, backupRotateAt: null, pointsPolicy: null,
};
const ledger = {
  opened: true, entryCount: "1", pendingCount: "0", issuedUnits: "9007199254740993",
  availableUnits: "0", heldUnits: "0", spentUnits: "9007199254740993", expiredUnits: "0",
};
const board = { ...viewer, asOf, policy, canExport: true, ledger };
const task = `issue/${id}/task.json`;
const asset = `issue/${id}/attachment-${companyId}.bin`;
const manifest = {
  ...viewer, ...selection, createdAt: asOf, expiresAt: viewer.accessExpiresAt, fileCount: 2, totalBytes: 7,
  files: [{ path: task, bytes: 5, sha256: version }, { path: asset, bytes: 2, sha256: version }],
};
const binary = { encoding: "base64", data: "AP8=" };
const snapshot = { manifest, manifestSha256: version, files: { [task]: '"单"', [asset]: binary } };

describe("continuity read contracts", () => {
  it("allows exhausted credit and protects the owner-only lossless summary", () => {
    expect(continuityBoardSchema.parse(board)).toEqual(board);
    expect(continuityBoardSchema.safeParse({ ...board, canExport: false, ledger: null }).success).toBe(true);
    for (const change of [
      { canExport: false }, { ledger: null }, { ledger: { ...ledger, issuedUnits: 1 } },
      { ledger: { ...ledger, heldUnits: "-1" } }, { ledger: { ...ledger, rate: "1" } },
      { accessExpiresAt: asOf }, { policy: { ...policy, state: "expired" } }, { policy: { ...policy, effectiveAt: asOf } },
    ]) expect(continuityBoardSchema.safeParse({ ...board, ...change }).success).toBe(false);
  });

  it("binds the read-only projection to the approved window and manual points review", () => {
    const readOnly = {
      state: "read_only", effectiveAt: asOf, readOnlyUntil: viewer.accessExpiresAt, pointsPolicy: "manual_review",
      retainUntil: "2030-02-01T00:00:00Z", backupRotateAt: "2030-03-01T00:00:00Z",
    };
    const view = { ...board, policy: readOnly };
    expect(continuityBoardSchema.parse(view)).toEqual(view);
    for (const change of [
      { accessExpiresAt: null }, { accessExpiresAt: readOnly.retainUntil }, { asOf: readOnly.readOnlyUntil },
      { policy: { ...readOnly, pointsPolicy: "refund" } }, { policy: { ...readOnly, retainUntil: null } },
      { policy: { ...readOnly, retainUntil: asOf } }, { policy: { ...readOnly, backupRotateAt: asOf } },
    ]) expect(continuityBoardSchema.safeParse({ ...view, ...change }).success).toBe(false);
  });

  it("pages one category with no caller-supplied scope, access or billing parameters", () => {
    for (const kind of ["issue", "skill", "ledger"]) {
      expect(continuityCatalogInputSchema.parse({ kind, cursor: id })).toEqual({ kind, cursor: id });
    }
    for (const change of [
      { kind: "company" }, { cursor: "" }, { cursor: "https://example.invalid" }, { cursor: "a".repeat(1025) },
      { limit: 1 }, { companyId }, { userId: viewer.userId }, { includeRestricted: true }, { action: "charge" },
    ]) expect(continuityCatalogInputSchema.safeParse({ kind: "issue", ...change }).success).toBe(false);
    const item = { id, version, label: "Q-1" };
    const page = { ...viewer, kind: "issue", items: [item], nextCursor: null };
    expect(continuityCatalogSchema.parse(page)).toEqual(page);
    for (const items of [
      [item, item], [{ ...item, price: "1" }], [{ ...item, label: "https://example.invalid" }],
      Array.from({ length: CONTINUITY_PAGE_SIZE + 1 }, (_, i) => ({ ...item, id: id.slice(0, -2) + String(i).padStart(2, "0") })),
    ]) expect(continuityCatalogSchema.safeParse({ ...page, items }).success).toBe(false);
  });

  it("requires a bounded, explicit selection unique after UUID normalization", () => {
    const item = { id, version };
    const items = Array.from({ length: CONTINUITY_MAX_ITEMS }, (_, i) => ({ id: id.slice(0, -1) + i, version }));
    expect(continuitySnapshotInputSchema.parse({ ...selection, items }).items).toHaveLength(CONTINUITY_MAX_ITEMS);
    for (const change of [
      { items: [] }, { items: [...items, { id: companyId, version }] }, { items: [item, { id: id.toUpperCase(), version }] },
      { items: [{ id }] }, { items: [{ id, version: 1 }] }, { items: [{ id, version: version.toUpperCase() }] },
      { items: [{ ...item, kind: "skill" }] }, { items: [{ ...item, path: task }] }, { cursor: id }, { idempotencyKey: id },
    ]) expect(continuitySnapshotInputSchema.safeParse({ ...selection, ...change }).success).toBe(false);
  });

  it("limits the manifest to generated, category-specific paths and exactly the selected items", () => {
    for (const path of [
      task, asset, `issue/${id}/attachments.json`, `issue/${id}/quotes.csv`, `issue/${id}/events.json`,
      `issue/${id}/acceptance.json`, `skill/${id}/version.json`, `skill/${id}/file-1.txt`, `ledger/${id}/ledger.json`,
    ]) expect(continuityManifestFileSchema.safeParse({ ...manifest.files[0], path }).success).toBe(true);
    for (const path of [
      "../task.json", "manifest.json", "https://example.invalid", `issue/${id}/客户.json`,
      `issue/${id}/../events.json`, `issue/${id}/ledger.json`, `issue/${id}/task.json.exe`,
      `issue/${companyId}/task.json`, `skill/${id}/version.json`,
    ]) {
      const files = [{ ...manifest.files[0], path }, manifest.files[1]];
      expect(continuityManifestSchema.safeParse({ ...manifest, files }).success).toBe(false);
    }
    for (const change of [
      { fileCount: 1 }, { totalBytes: 6 }, { fileCount: CONTINUITY_MAX_FILES + 1 },
      { files: [{ ...manifest.files[0], path: asset }, manifest.files[1]] },
      { items: [...selection.items, { id: companyId, version }] }, { expiresAt: asOf },
      { accessExpiresAt: "2030-01-01T00:00:59Z" }, { accessExpiresAt: null, expiresAt: "2030-01-01T00:01:01Z" },
    ]) expect(continuityManifestSchema.safeParse({ ...manifest, ...change }).success).toBe(false);
    expect(continuityManifestFileSchema.safeParse({ ...manifest.files[0], bytes: CONTINUITY_MAX_BYTES + 1 }).success).toBe(false);
  });

  it("checks UTF-8 and decoded binary lengths, canonical base64 and exact file membership", () => {
    expect(continuitySnapshotSchema.parse(snapshot)).toEqual(snapshot);
    // Both sides hash the parsed object, even if a transport reorders its keys.
    const reordered = {
      ...Object.fromEntries(Object.entries(manifest).reverse()),
      items: [{ version, id }],
      files: manifest.files.map(({ path, bytes, sha256 }) => ({ sha256, bytes, path })),
    };
    expect(JSON.stringify(continuityManifestSchema.parse(reordered))).toBe(JSON.stringify(manifest));
    for (const files of [
      { [task]: '"单"' }, { ...snapshot.files, [task]: "单" }, { ...snapshot.files, [asset]: { ...binary, data: "AP9=" } },
      { ...snapshot.files, ["__proto__"]: "" }, { ...snapshot.files, [asset]: "12" },
      { ...snapshot.files, [asset]: { ...binary, data: "AA==" } }, { ...snapshot.files, [asset]: { ...binary, url: task } },
      { ...snapshot.files, [asset]: { ...binary, contentType: "text/html" } }, { ...snapshot.files, [`issue/${id}/events.json`]: "" },
    ]) expect(continuitySnapshotSchema.safeParse({ ...snapshot, files }).success).toBe(false);
    for (const change of [{ manifestSha256: "" }, { downloadUrl: task }, { sessionId: id }]) {
      expect(continuitySnapshotSchema.safeParse({ ...snapshot, ...change }).success).toBe(false);
    }
  });
});
