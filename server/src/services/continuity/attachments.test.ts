import { Readable } from "node:stream";
import { drizzle } from "drizzle-orm/pg-proxy";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CONTINUITY_MAX_BYTES, CONTINUITY_MAX_FILES } from "@paperclipai/shared";
import { createStorageService } from "../../storage/service.js";
import type { StorageProvider } from "../../storage/types.js";
import { issueAttachments, issueAttachmentVersion } from "./attachments.js";
import type { ContinuityContext } from "./context.js";
import { createVolume, sha256 } from "./files.js";

const decide = vi.hoisted(() => vi.fn());
vi.mock("../authorization.js", () => ({ authorizationService: () => ({ decide }) }));
vi.mock("../agent-invokability.js", () => ({ isManualOnly: () => true }));

const uuid = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const companyId = uuid(1), issueId = uuid(2), attachmentId = uuid(3), generation = uuid(4);
const key = `${companyId}/issues/${issueId}/2026/12/23/${uuid(5)}-private_filename.csv`;
const file = `issue/${issueId}/attachment-${attachmentId}.bin`;
const index = `issue/${issueId}/attachments.json`;
const bytes = Buffer.from("甲,乙\r\n1,2\r\n");
const source = {
  id: uuid(6), companyId, issueId, attachmentId, provider: "local_disk", objectKey: key,
  createdByAgentId: null, createdByUserId: "uploader", contentType: "text/csv",
  byteSize: String(bytes.length), sha256: sha256(bytes), assetVersion: "1", linkVersion: "2",
};

// Keep native asset-content-access, Drizzle parameter encoding, StorageService,
// streams and the volume writer. No DB server, account, disk object or network.
function view(rows: object[] = [source]) {
  const statements: { query: string; args: unknown[] }[] = [];
  const record = { rows, linkedIssue: issueId };
  const tx = drizzle(async (query, args, method) => {
    statements.push({ query, args });
    if (method === "execute") return { rows: record.rows };
    if (query.includes('from "issues"')) return { rows: [[issueId]] };
    if (query.includes('from "issue_attachments"')) return { rows: [[record.linkedIssue]] };
    if (query.includes('from "case_attachments"') || query.includes('from "runner_api_response_reservations"')) {
      return { rows: [] };
    }
    throw new Error("unexpected query");
  });
  const getObject = vi.fn<StorageProvider["getObject"]>(async () => ({
    stream: Readable.from([bytes.subarray(0, 3), bytes.subarray(3)]), contentLength: bytes.length,
  }));
  const storage = createStorageService({
    id: "local_disk", getObject, putObject: vi.fn(), headObject: vi.fn(), deleteObject: vi.fn(),
  });
  const now = vi.fn(async () => new Date(0));
  const controller = new AbortController();
  const member = { role: "owner", userId: "viewer", generation };
  const ctx = {
    ...member, member, tx, companyId, sessionId: "session", signal: controller.signal, storage,
    trackVisibleIssue: vi.fn(), now, accessExpiresAt: new Date(60_000).toISOString(),
  } as unknown as ContinuityContext;
  const volume = createVolume("issue", true);
  const files = volume.forItem(issueId);
  const run = async () => {
    await issueAttachments(ctx, issueId, files);
    const result = volume.finish();
    return { ...result, index: JSON.parse(result.files[index] as string) };
  };
  return { ctx, statements, getObject, record, run, files, now, controller };
}

async function exportText(text: string, contentType: string, extension: string) {
  const body = Buffer.from(text);
  const { run, getObject } = view([{
    ...source, contentType, objectKey: key.replace(/csv$/, extension),
    byteSize: String(body.length), sha256: sha256(body),
  }]);
  getObject.mockResolvedValueOnce({ stream: Readable.from([body]) });
  return run();
}

beforeEach(() => {
  decide.mockReset().mockResolvedValue({ allowed: true });
});

describe("continuity issue originals", () => {
  it("binds the catalogue to link and content revisions without opening storage", async () => {
    const { ctx, record, getObject, statements } = view();
    const version = () => issueAttachmentVersion(ctx, issueId);
    const original = await version();
    for (const change of [{ linkVersion: "3" }, { assetVersion: "4" }, { sha256: "f".repeat(64) }]) {
      record.rows = [{ ...source, ...change }];
      expect(await version()).not.toBe(original);
    }
    expect(getObject).not.toHaveBeenCalled();
    expect(statements[0].args).toEqual(expect.arrayContaining([companyId, issueId, generation, ctx.userId]));
    expect(statements[0].query).not.toMatch(/original_filename|\.body|\.description|quote_terms/);
  });

  it("delivers the exact verified original under an opaque name and rechecks the native actor", async () => {
    const { run, ctx, getObject } = view();
    const result = await run();
    expect(result.files[file]).toEqual({ encoding: "base64", data: bytes.toString("base64") });
    expect(result.index).not.toHaveProperty("reason");
    expect(result.index.items).toEqual([{ id: attachmentId, path: file }]);
    expect(result.manifestFiles).toContainEqual({ path: file, bytes: bytes.length, sha256: source.sha256 });
    expect(JSON.stringify(result.files)).not.toMatch(/private_filename|uploader|local_disk|objectKey/);
    expect(getObject).toHaveBeenCalledWith(expect.objectContaining({ objectKey: key, signal: expect.any(AbortSignal) }));
    expect(ctx.trackVisibleIssue).toHaveBeenCalledWith(issueId);
    expect(decide).toHaveBeenCalledWith(expect.objectContaining({ action: "company_scope:read" }));
    for (const [request] of decide.mock.calls) {
      expect(request.actor).toEqual({ type: "board", userId: ctx.userId, source: "session", ignoreInstanceAdmin: true });
    }
  });

  it("rejects a stale generation, missing session or administrator role before reading", async () => {
    for (const change of [{ role: "admin" }, { sessionId: "" }, { generation: uuid(10) }]) {
      const { ctx, run, getObject, statements } = view();
      Object.assign(ctx, change);
      await expect(run()).rejects.toMatchObject({ status: 404 });
      expect(getObject).not.toHaveBeenCalled();
      expect(statements).toEqual([]);
    }
  });

  it("honors a denied secondary native source without opening or naming the object", async () => {
    const { run, getObject, record } = view();
    record.linkedIssue = uuid(8);
    decide.mockImplementation(async ({ resource }) => ({ allowed: resource.issueId !== uuid(8) }));
    await expect(run()).rejects.toMatchObject({ status: 404 });
    expect(getObject).not.toHaveBeenCalled();
  });

  it("rechecks source exclusivity after waiting for the asset lock, before any read", async () => {
    const { run, record, getObject } = view();
    decide.mockResolvedValueOnce({ allowed: true }).mockImplementationOnce(async () => {
      record.rows = [];
      return { allowed: true };
    });
    await expect(run()).rejects.toMatchObject({ status: 412 });
    expect(getObject).not.toHaveBeenCalled();
  });

  it("omits untrusted paths and mismatched or agent provenance even from the index", async () => {
    const invalid = [
      { companyId: uuid(7) }, { issueId: uuid(8) }, { createdByUserId: null }, { createdByUserId: "local-board" },
      { createdByAgentId: uuid(9) },
      ...[key.replace(companyId, uuid(7)), key.replace(issueId, uuid(8)), key.replace("issues/", "cases/"),
        key.replace("issues/", "assets/issues/"), key.replace(issueId, "drafts"), "https://invalid.example/",
        key + "/../../file", key + "%2f", key + "\\file", key + "?sig"].map(objectKey => ({ objectKey })),
    ];
    const { run, getObject } = view(invalid.map(change => ({ ...source, ...change })));
    const result = await run();
    expect(result).toEqual(await view([]).run());
    expect(result.index).not.toHaveProperty("reason");
    expect(getObject).not.toHaveBeenCalled();
  });

  it("aborts delivery if a source link or permission changes while reading", async () => {
    const { run, record, getObject } = view();
    getObject.mockImplementationOnce(async () => {
      record.rows = [];
      return { stream: Readable.from([bytes]) };
    });
    await expect(run()).rejects.toMatchObject({ status: 412 });
  });

  it("checks expiry immediately before and after each read", async () => {
    for (const before of [true, false]) {
      const { run, getObject, now } = view();
      if (!before) now.mockResolvedValueOnce(new Date(0));
      now.mockResolvedValue(new Date(60_000));
      await expect(run()).rejects.toMatchObject({ status: 404 });
      expect(getObject).toHaveBeenCalledTimes(before ? 0 : 1);
    }
  });

  it("does not turn a failed read into a coverage notice once access expires", async () => {
    const { run, now, getObject } = view();
    getObject.mockImplementationOnce(async () => {
      now.mockResolvedValue(new Date(60_000));
      throw new Error(key);
    });
    await expect(run()).rejects.toMatchObject({ status: 404, message: expect.not.stringContaining(key) });
  });

  it("rejects wrong length, digest, overrun and truncated streams and always closes them", async () => {
    for (const body of [Buffer.alloc(bytes.length), bytes.subarray(1), Buffer.concat([bytes, bytes]), bytes]) {
      const { run, getObject } = view();
      const stream = Readable.from([body]);
      getObject.mockResolvedValueOnce({ stream, contentLength: body === bytes ? bytes.length + 1 : undefined });
      const result = await run();
      expect(result.files[file]).toBeUndefined();
      expect(result.index.items).toEqual([{ id: attachmentId, reason: expect.stringContaining("摘要") }]);
      expect(stream.destroyed).toBe(true);
    }
  });

  it("bounds failed reads across a volume and never serializes a provider error", async () => {
    const large = { ...source, byteSize: String(CONTINUITY_MAX_BYTES / 2 + 1) };
    const { run, getObject } = view([large, { ...large, attachmentId: uuid(9) }]);
    getObject.mockRejectedValue(new Error(key));
    const result = await run();
    expect(getObject).toHaveBeenCalledTimes(1);
    expect(result.index.items[0].reason).toContain("来源不可用");
    expect(result.index.items[1].reason).toContain("分卷");
    expect(JSON.stringify(result.files)).not.toContain("private_filename");
  });

  it("reports scan and byte limits without truncating, or opening external or opaque formats", async () => {
    const overflow = view(Array(CONTINUITY_MAX_FILES + 1).fill(source));
    expect((await overflow.run()).index.reason).toContain("分卷");
    expect(overflow.getObject).not.toHaveBeenCalled();
    for (const change of [{ byteSize: String(CONTINUITY_MAX_BYTES + 1) }, { provider: "s3" },
      { contentType: "application/zip" }, { sha256: "" }]) {
      const { run, getObject } = view([{ ...source, ...change }]);
      expect((await run()).index.items[0].reason).toBeTruthy();
      expect(getObject).not.toHaveBeenCalled();
    }
  });

  it("reserves the index when the volume has no space for another original", async () => {
    const { run, files, getObject } = view();
    for (let n = 0; n < CONTINUITY_MAX_FILES - 1; n++) {
      files.add(`issue/${issueId}/attachment-${uuid(100 + n)}.bin`, "x");
    }
    const result = await run();
    expect(result.index.items[0].reason).toContain("分卷");
    expect(result.manifestFiles).toHaveLength(CONTINUITY_MAX_FILES);
    expect(getObject).not.toHaveBeenCalled();
  });

  it("reports the same coverage gap without disclosing rejected contents or identifiers", async () => {
    const empty = await view([]).run();
    const withheld = await exportText("底价", "text/csv", "csv");
    expect(Object.keys(withheld.files)).toEqual([index]);
    expect(withheld.index).toEqual({ ...empty.index, reason: expect.stringContaining("未全部") });
    for (const payload of [
      "API_KEY", "https://invalid.example/", "x,=1", "x,\u0000", "私聊",
      "底 价", "底_价", "返-利", "成\u3000本", "密\u034f钥", "凭\u0301据", "私\ufe0f聊",
      "成-本", "成\n本", "成\t本期", "已完成\t本期\t成＿本",
      "供＿应-商", "采\u{e0100}购价", "保\u3164密", "系统提\u2011示词", "口\r\n令",
    ]) {
      expect(await exportText(payload, "text/csv", "csv")).toEqual(withheld);
    }
  });

  it("withholds joined native credential formats without revealing the match, source or count", async () => {
    const withheld = await exportText("底价", "text/plain", "txt");
    const zeros = (size: number) => "0".repeat(size);
    const samples = [
      ...Array.from("pousr", letter => "gh" + letter + "_" + zeros(16)),
      "github_pat_" + zeros(16), "sk-" + zeros(12), "sk-proj-" + zeros(12),
      "ghp_" + zeros(7) + "__" + zeros(7), "xoxb-" + zeros(4) + "--" + zeros(4),
      ...["sk_live_", "sk_test_", "rk_live_", "rk_test_"].map(prefix => prefix + zeros(16)),
      ...Array.from("baprs", letter => "xox" + letter + "-" + zeros(10)),
      "AKIA" + zeros(16), "ASIA" + zeros(16), "AIza" + zeros(20), "glpat-" + zeros(16),
      "npm_" + zeros(20), "hf_" + zeros(20), "lin_api_" + zeros(20), "sbp_" + zeros(20),
      ["SG", zeros(16), zeros(16)].join("."), ["eyJ" + zeros(8), zeros(8), zeros(8)].join("."),
      ["eyJ" + zeros(5), zeros(8), zeros(8)].join("."),
      ["eyJ" + zeros(5), "", zeros(8), zeros(8), zeros(8)].join("."),
      ["eyJ" + zeros(5), "", zeros(8), zeros(2), zeros(8)].join("."),
      [Buffer.from(' {"alg":"invalid"}').toString("base64url"), zeros(8), zeros(8)].join("."),
    ];
    for (const sample of samples) {
      for (const separator of ["_", ".", "-"]) {
        const result = await exportText(`A${separator}${sample}${separator}B`, "text/plain", "txt");
        expect(result.files[file] === undefined).toBe(true);
        expect(result).toEqual(withheld);
      }
    }
  });

  it("preserves harmless dotted lists, repeated separators and short lookalikes byte-for-byte", async () => {
    const text = "log_2026-01_check.A_hf_list\r\nquarter1.delivery.revision\nexample1..delivery.revision.estimate\n"
      + "step-1._.".repeat(2048) + "done";
    const result = await exportText(text, "text/plain", "txt");
    expect(result.files[file]).toEqual({ encoding: "base64", data: Buffer.from(text).toString("base64") });
    expect(result.index).not.toHaveProperty("reason");
  });

  it("keeps verified originals and a single neutral notice regardless of the number withheld", async () => {
    const body = Buffer.from("私聊");
    const mixed = async (count: number) => {
      const blocked = Array.from({ length: count }, (_, n) => ({
        ...source, id: uuid(10 + n), attachmentId: uuid(20 + n), objectKey: key.replace(uuid(5), uuid(30 + n)),
        byteSize: String(body.length), sha256: sha256(body),
      }));
      const { run, getObject } = view([source, ...blocked]);
      getObject.mockImplementation(async ({ objectKey }) => ({ stream: Readable.from([objectKey === key ? bytes : body]) }));
      return run();
    };
    const result = await mixed(1);
    expect(result.index).toEqual({ ...(await view().run()).index, reason: expect.stringContaining("未全部") });
    expect(result.files[file]).toEqual({ encoding: "base64", data: bytes.toString("base64") });
    expect(await mixed(2)).toEqual(result);
  });

  it("keeps status and period headings in separate cells or list items byte-for-byte", async () => {
    for (const [text, mime, ext] of [
      ["已完成\t本期\r\n", "text/tab-separated-values", "tsv"],
      ["已完成\n- 本期", "text/markdown", "md"],
    ] as const) {
      const result = await exportText(text, mime, ext);
      expect(result.files[file]).toEqual({ encoding: "base64", data: Buffer.from(text).toString("base64") });
    }
  });

  it("preserves safe Markdown lists and negative decimals as opaque, byte-exact originals", async () => {
    const text = "\uFEFF# 核对记录\r\n- 确认箱数。\r\n  + Check labels\r\n-12.50\r\n";
    for (const ext of ["md", "markdown"]) {
      const result = await exportText(text, "text/markdown", ext);
      expect(result.index).not.toHaveProperty("reason");
      expect(result.files[file]).toEqual({ encoding: "base64", data: Buffer.from(text).toString("base64") });
      expect(result.manifestFiles).toContainEqual({ path: file, bytes: Buffer.byteLength(text), sha256: sha256(text) });
    }
  });

  it("keeps strict cell checks for tables, MIME mismatches and suspicious Markdown", async () => {
    const denied = await exportText("底价", "text/csv", "csv");
    for (const [mime, ext] of [["text/csv", "csv"], ["text/tab-separated-values", "tsv"],
      ["text/csv", "md"], ["text/markdown", "csv"], ["text/markdown", "tsv"], ["text/plain", "md"]] as const) {
      for (const text of ["-12.50", "- Check", "x, \" ＝1\"", "x\t+1", "x;@A1"]) {
        expect(await exportText(text, mime, ext)).toEqual(denied);
      }
    }
    for (const text of ["- Check,1", "- Check\t1", "x;-12", "-1+2", "- SUM(A1)", "+ cmd|x", "=1",
      "- Check\n@A1", "- API KEY", "- 私聊", "- 机密", "- 绝密", "- confidential", "- Check\nhttps://invalid.example/"]) {
      expect(await exportText(text, "text/markdown", "md")).toEqual(denied);
    }
  });

  it("cancels a stalled stream without waiting for another chunk", async () => {
    const { run, getObject, controller } = view();
    const stream = new Readable({ read() { controller.abort(); } });
    getObject.mockResolvedValueOnce({ stream });
    await expect(run()).rejects.toMatchObject({ name: "AbortError" });
    expect(stream.destroyed).toBe(true);
  });

  it("releases a late provider response after cancellation during open", async () => {
    const { run, getObject, controller } = view();
    const stream = Readable.from([bytes]);
    let finish!: () => void;
    getObject.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ stream });
      controller.abort();
    }));
    await expect(run()).rejects.toMatchObject({ name: "AbortError" });
    finish();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(stream.destroyed).toBe(true);
  });
});
