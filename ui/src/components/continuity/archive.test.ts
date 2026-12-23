// @vitest-environment node

import { createHash, randomUUID } from "node:crypto";
import {
  continuityBoardSchema, continuityCatalogSchema, continuityManifestSchema,
  type ContinuitySnapshot, type ContinuitySnapshotInput,
} from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { continuityApi, ContinuityMismatch } from "@/api/continuity";
import { readZipArchive } from "@/lib/zip";
import { downloadVolume, SelectionChanged } from "./archive";

vi.mock("@/lib/page-visibility", () => ({
  getPageVisibility: () => ({ visible: true, focused: true }), getVisibilityHeaderValue: () => "focused",
}));
vi.mock("@/api/errors", () => ({ apiErrorMessage: () => "error", parseRetryAfter: () => null }));

const now = Date.now();
const at = (delta: number) => new Date(now + delta).toISOString();
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const viewer = { companyId: randomUUID(), userId: randomUUID(), viewerRevision: sha("r"), accessExpiresAt: at(30_000) };
const board = continuityBoardSchema.parse({
  ...viewer, asOf: at(0), canExport: true,
  policy: { state: "read_only", effectiveAt: at(-5000), readOnlyUntil: at(30_000),
    retainUntil: at(40_000), backupRotateAt: at(50_000), pointsPolicy: "manual_review" },
  ledger: { opened: false, issuedUnits: "0", availableUnits: "0", heldUnits: "0", spentUnits: "0",
    expiredUnits: "0", entryCount: "0", pendingCount: "0" },
});
const row = { id: randomUUID(), version: sha("v") };
const input: ContinuitySnapshotInput = { kind: "issue", items: [row] };
const catalog = continuityCatalogSchema.parse({
  ...viewer, kind: input.kind, items: [{ ...row, label: "任务" }], nextCursor: "v.next",
});
const task = `issue/${row.id}/task.json`;
const file = `issue/${row.id}/attachment-${randomUUID()}.bin`;
const text = JSON.stringify({ value: "文件" });
const binary = Buffer.from([255, 0, 1, 128]);
const manifest = continuityManifestSchema.parse({
  ...viewer, ...input, createdAt: at(-500), expiresAt: at(5000), fileCount: 2,
  totalBytes: Buffer.byteLength(text) + binary.length,
  files: [
    { path: task, bytes: Buffer.byteLength(text), sha256: sha(text) },
    { path: file, bytes: binary.length, sha256: sha(binary) },
  ],
});
const snapshot: ContinuitySnapshot = {
  manifest, manifestSha256: sha(JSON.stringify(manifest)),
  files: { [task]: text, [file]: { encoding: "base64", data: binary.toString("base64") } },
};

const fetcher = vi.fn<typeof fetch>();
const click = vi.fn();
const controller = () => new AbortController().signal;
const page = { kind: input.kind, cursor: "v.page" };
const download = (signal = controller()) => downloadVolume(board, catalog, page, input, signal, () => {});

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(now);
  vi.stubGlobal("document", { createElement: () => ({ click }) });
  vi.stubGlobal("fetch", fetcher);
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:volume");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fetcher.mockReset();
  click.mockReset();
});

describe("continuity reads", () => {
  it("binds all three requests to the current viewer and keeps cursors and selections out of URLs", async () => {
    const root = `/api/companies/${viewer.companyId}/continuity`;
    fetcher.mockResolvedValueOnce(Response.json(board)).mockResolvedValueOnce(Response.json(catalog))
      .mockResolvedValueOnce(Response.json(snapshot));
    await continuityApi.board(viewer, controller());
    await continuityApi.catalog(viewer, page, controller());
    await continuityApi.snapshot(viewer, input, controller());
    expect(fetcher.mock.calls.map(([url, init]) => [url, init?.method, init?.body])).toEqual([
      [root, "GET", undefined], [root + "/catalog", "POST", JSON.stringify(page)],
      [root + "/snapshot", "POST", JSON.stringify(input)],
    ]);
    for (const [, init] of fetcher.mock.calls) {
      expect(init).toMatchObject({ cache: "no-store", mode: "same-origin", redirect: "error", credentials: "same-origin" });
      const headers = new Headers(init?.headers);
      expect(headers.get("X-Coordination-User-Id")).toBe(viewer.userId);
      expect(headers.get("X-Coordination-Revision")).toBe(viewer.viewerRevision);
      expect(headers.get("Content-Type")).toBe("application/json");
    }
  });

  it("rejects expired callers, duplicate choices and oversized volumes before fetching", async () => {
    await expect(continuityApi.board({ ...viewer, accessExpiresAt: at(0) }, controller())).rejects.toMatchObject({ status: 403 });
    for (const items of [[row, row], Array.from({ length: 6 }, () => ({ ...row, id: randomUUID() }))]) {
      await expect(continuityApi.snapshot(viewer, { ...input, items }, controller())).rejects.toThrow();
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([{ companyId: randomUUID() }, { userId: randomUUID() }, { viewerRevision: sha("changed") },
    { kind: "skill" }, { accessExpiresAt: at(0) }])("discards mismatched catalog %o", async change => {
    fetcher.mockResolvedValueOnce(Response.json({ ...catalog, ...change }));
    await expect(continuityApi.catalog(viewer, { kind: "issue" }, controller())).rejects.toThrow();
  });
});

describe("explicit continuity downloads", () => {
  it("checks a read-only volume, preserves exact bytes and revokes its one-use local URL", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    fetcher.mockResolvedValueOnce(Response.json(snapshot)).mockResolvedValueOnce(Response.json(catalog))
      .mockResolvedValueOnce(Response.json(board));
    await expect(download()).resolves.toMatchObject({ fileCount: 2, totalBytes: manifest.totalBytes, missingAttachments: true });
    expect(fetcher.mock.calls[1][1]?.body).toBe(JSON.stringify(page));
    expect(fetcher.mock.calls[2][0]).toBe(`/api/companies/${viewer.companyId}/continuity`);
    const blob = vi.mocked(URL.createObjectURL).mock.calls[0][0] as Blob;
    const zip = await readZipArchive(await blob.arrayBuffer());
    expect(zip.files).toEqual({ [task]: text, [file]: { encoding: "base64", data: binary.toString("base64"),
      contentType: "application/octet-stream" }, "manifest.json": JSON.stringify(manifest),
      "manifest.sha256": `${snapshot.manifestSha256}  manifest.json\n` });
    expect(click).toHaveBeenCalledOnce();
    vi.runAllTimers();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:volume");
  });

  it.each([true, false])("distinguishes indexed attachment omissions (%s) from file integrity", async missingAttachments => {
    const path = `issue/${row.id}/attachments.json`;
    const json = JSON.stringify({ items: [{ path: file }, ...(missingAttachments ? [{ reason: "offline" }] : [])] });
    const bytes = Buffer.byteLength(json);
    const changed = { ...manifest, fileCount: 3, totalBytes: manifest.totalBytes + bytes,
      files: [...manifest.files, { path, bytes, sha256: sha(json) }] };
    fetcher.mockResolvedValueOnce(Response.json({ files: { ...snapshot.files, [path]: json }, manifest: changed,
      manifestSha256: sha(JSON.stringify(changed)) })).mockResolvedValueOnce(Response.json(catalog))
      .mockResolvedValueOnce(Response.json(board));
    await expect(download()).resolves.toMatchObject({ fileCount: 3, missingAttachments });
  });

  it.each([
    { manifestSha256: sha("changed") },
    { files: { ...snapshot.files, [task]: text.replace("文", "原") } },
    { files: { ...snapshot.files, [file]: { encoding: "base64", data: "AAAAAA==" } } },
    { files: { ...snapshot.files, "../extra": "" } },
    { files: { [task]: text } },
  ])("rejects a corrupt, incomplete or unlisted payload %#", async change => {
    fetcher.mockResolvedValueOnce(Response.json({ ...snapshot, ...change }));
    await expect(download()).rejects.toBeInstanceOf(ContinuityMismatch);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it.each([
    { items: [{ ...row, version: sha("other") }] }, { fileCount: 1 }, { totalBytes: text.length },
    { userId: randomUUID() }, { viewerRevision: sha("other") }, { expiresAt: at(0) },
    { createdAt: at(1) },
  ])("rejects a rehashed but unauthorized manifest %o", async change => {
    const altered = { ...manifest, ...change };
    fetcher.mockResolvedValueOnce(Response.json({ ...snapshot, manifest: altered, manifestSha256: sha(JSON.stringify(altered)) }))
      .mockResolvedValueOnce(Response.json(catalog)).mockResolvedValueOnce(Response.json(board));
    await expect(download()).rejects.toThrow();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it.each([{ items: [] }, { items: [{ ...row, version: sha("new"), label: "任务" }] }])("reports a changed selection after hashing %#", async ({ items }) => {
    fetcher.mockResolvedValueOnce(Response.json(snapshot)).mockResolvedValueOnce(Response.json({ ...catalog, items }));
    await expect(download()).rejects.toBeInstanceOf(SelectionChanged);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
  });

  it.each([404, 412])("preserves a final board rejection (%i) after a successful catalog check", async status => {
    fetcher.mockResolvedValueOnce(Response.json(snapshot)).mockResolvedValueOnce(Response.json(catalog))
      .mockResolvedValueOnce(Response.json({}, { status }));
    const readBoard = vi.fn(continuityApi.board);
    await expect(downloadVolume(board, catalog, page, input, controller(), () => {}, readBoard)).rejects.toMatchObject({ status });
    expect(readBoard).toHaveBeenCalledOnce();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
  });

  it.each(["cancel", "expiry", "role", "session"])("blocks %s during the final check", async reason => {
    const operation = new AbortController();
    fetcher.mockResolvedValueOnce(Response.json(snapshot)).mockResolvedValueOnce(Response.json(catalog)).mockImplementationOnce(async () => {
      if (reason === "cancel") operation.abort();
      if (reason === "expiry") vi.mocked(Date.now).mockReturnValue(now + 5000);
      if (reason === "role") return Response.json({ ...board, canExport: false, ledger: null });
      if (reason === "session") return Response.json({ ...board, viewerRevision: sha("other") });
      return Response.json(board);
    });
    await expect(download(operation.signal)).rejects.toThrow();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
  });
});
