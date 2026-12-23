import { readFile } from "node:fs/promises";
import { drizzle } from "drizzle-orm/pg-proxy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CONTINUITY_PAGE_SIZE, continuityCatalogSchema, stringifyFrontmatter, type CompanySkillVersionFileInventoryEntry as SkillFile,
} from "@paperclipai/shared";
import { skillPackageManifest, skillPackageManifestBytes } from "../skill-package-files.js";
import { skillPackageStore, skillVersionFileMap } from "../skill-package-store.js";
import type { ContinuityContext } from "./context.js";
import { createVolume, sha256 } from "./files.js";
import { skillCatalog, skillSnapshot } from "./skills.js";

vi.mock("node:fs/promises", async original => ({
  ...await original<typeof import("node:fs/promises")>(), readFile: vi.fn(),
}));
vi.mock("../skill-package-store.js", async original => ({
  ...await original<typeof import("../skill-package-store.js")>(), skillPackageStore: vi.fn(),
}));
vi.mock("../../middleware/logger.js", () => ({ logger: { warn: vi.fn() } }));

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const companyId = id(1), generation = id(2), skillId = id(3), versionId = id(4), packageId = id(5);
const viewer = { companyId, userId: "owner", viewerRevision: "a".repeat(64), accessExpiresAt: new Date(5000).toISOString() };
const member = { role: "owner", generation, userId: viewer.userId };
const main: SkillFile = {
  kind: "skill", path: "SKILL.md",
  content: "---\nname: handoff\ndescription: 交接\n---\n\n按[核对表](references/核对.md)记录缺口。\n",
};
const reference: SkillFile = { path: "references/核对.md", kind: "reference", content: "核对数量和单位。\r\n" };
const bodies = [main, reference];
const inventory = bodies.map(({ path, kind }) => ({ path, kind }));
const manifest = skillPackageManifest(bodies);
const manifestBytes = skillPackageManifestBytes(manifest);
const prefix = `${companyId}/skill-packages/${id(6)}`;
const receipt = {
  format: "tar-gzip-v1", provider: "local_disk", durable: true, manifestKey: prefix + "/manifest.json",
  archiveSha256: sha256("archive"), manifestSha256: sha256(manifestBytes),
  archiveKey: prefix + "/files.tar.gz", archiveBytes: 300, manifestBytes: manifestBytes.length,
  fileCount: manifest.files.length, totalBytes: manifest.totalBytes,
};
const mapped = skillVersionFileMap(bodies);
const row = [versionId, skillId, 3, "交接", "17", "18", null, null];
const packaged = [...row.slice(0, 6), packageId, manifest.contentHash];
const record = [inventory, sha256(main.content), null, bodies];
const packageRecord = [inventory, sha256(main.content), mapped, []];

// Keep native skillAccessService, PostgreSQL predicates, redaction and the
// actual volume writer. Substitute the SQL transport and scratch I/O only.
function view(...responses: (unknown[][] | Error)[]) {
  const statements: { sql: string; args: unknown[] }[] = [];
  const tx = drizzle(async (sql, args) => {
    if (sql.includes('from "company_skill_sources"') || sql.includes('from "project_skill_sources"')) {
      return { rows: [] };
    }
    statements.push({ sql, args });
    const rows = responses.shift();
    if (rows instanceof Error) throw rows;
    if (!rows) throw new Error("Unexpected query");
    return { rows };
  });
  const ctx = {
    ...viewer, ...member, member, sessionId: "session", tx, signal: new AbortController().signal, now: async () => new Date(1000),
    storage: { provider: "local_disk", getObject: vi.fn() },
  } as unknown as ContinuityContext;
  const volume = createVolume("skill", true);
  return { ctx, statements, volume, files: volume.forItem(versionId) };
}

async function select(header = row) {
  const { ctx } = view([header]);
  const { items } = await skillCatalog(ctx, { kind: "skill" });
  return items[0]!;
}

function inline(...files: SkillFile[]) {
  const index = files.map(({ path, kind }) => ({ path, kind }));
  return view([row], [[index, sha256(files[0]!.content), null, files]]);
}

beforeEach(() => { vi.stubEnv("BPROJECT_MANUAL_ONLY", "1"); });
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

describe("enterprise skill continuity", () => {
  it("uses only human-owned original shared current versions for the body-free keyset page", async () => {
    const rows = Array.from({ length: CONTINUITY_PAGE_SIZE + 1 }, (_, n) =>
      [id(100 + n), id(200 + n), 4, "password expired", "17", "18", null, null]);
    const { ctx, statements } = view(rows, [rows.at(-1)!]);
    const page = await skillCatalog(ctx, { kind: "skill" });
    continuityCatalogSchema.parse({ ...viewer, kind: "skill", ...page });
    expect(page.items).toHaveLength(CONTINUITY_PAGE_SIZE);
    expect(page.nextCursor).toBe(id(199 + CONTINUITY_PAGE_SIZE));
    expect(JSON.stringify(page)).not.toContain("password");
    const tail = await skillCatalog(ctx, { kind: "skill", cursor: page.nextCursor! });
    expect(tail.nextCursor).toBeNull();
    expect(tail.items[0]?.id).toBe(id(100 + CONTINUITY_PAGE_SIZE));
    expect(statements[1]?.args).toContain(page.nextCursor);
    const { sql, args } = statements[0]!;
    expect(args).toEqual(expect.arrayContaining([companyId, generation, "owner", "company", "managed"]));
    expect(sql).toContain("coordination.generation");
    expect(sql).toContain("clock_timestamp() <");
    expect(sql).toContain("company.skill_created");
    expect(sql).toContain("origin.revision_number = 1");
    expect(sql).toContain('"company_skill_versions"."id" = "company_skills"."current_version_id"');
    expect(sql).toContain('"company_skill_versions"."company_id" = "company_skills"."company_id"');
    for (const column of ["source_ref", "source_locator", "access_source_id", "forked_from_skill_id",
      "forked_from_company_id", "repository_snapshot_id", "repository_skill_path", "release_id"]) {
      expect(sql).toContain(`"${column}" is null`);
    }
    expect(sql).not.toMatch(/file_inventory|markdown|skill_test|comments|public_share_token" as/i);
    expect(sql).toMatch(/for share$/);
    await expect(skillCatalog(ctx, { kind: "skill", cursor: "invalid" })).rejects.toMatchObject({ status: 400 });
  });

  it("hides revoked, expired, missing and no-longer-current versions before checking the digest", async () => {
    const selection = await select();
    const { ctx, files, volume, statements } = view([], [], [[id(6), ...row.slice(1)]], [row]);
    for (const invalid of [{ role: "admin" as const }, { generation: id(80) }, { sessionId: "" }]) {
      await expect(skillSnapshot({ ...ctx, ...invalid }, selection, files)).rejects.toMatchObject({ status: 404 });
    }
    expect(statements).toHaveLength(0);
    for (const current of [ctx, { ...ctx, companyId: id(10) }, ctx, { ...ctx, now: async () => new Date(5000) }]) {
      await expect(skillSnapshot(current, { ...selection, version: "b".repeat(64) }, files)).rejects.toMatchObject({ status: 404 });
    }
    expect(statements).toHaveLength(4);
    expect(statements[1]?.args).toContain(id(10));
    expect(statements.every(({ args }) => args.includes(versionId))).toBe(true);
    expect(volume.fileCount).toBe(0);
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "0");
    await expect(skillCatalog(ctx, { kind: "skill" })).rejects.toMatchObject({ status: 404 });
  });

  it("returns 412 only for a still visible current ID with a changed selection", async () => {
    const selection = await select();
    const { ctx, statements, volume, files } = view([[...row.slice(0, 5), "19", null, null]], [row]);
    for (const current of [ctx, { ...ctx, viewerRevision: "b".repeat(64) }]) {
      await expect(skillSnapshot(current, selection, files)).rejects.toMatchObject({ status: 412 });
    }
    expect(statements).toHaveLength(2);
    expect(volume.fileCount).toBe(0);
    expect(skillPackageStore).not.toHaveBeenCalled();
  });

  it("keeps passive native tag lists, document-relative links and fragments byte-for-byte", async () => {
    const selection = await select();
    for (const fields of [
      stringifyFrontmatter({ name: "handoff", description: "交接\n核验", tags: ["验收", "new-hire", "step one"] }),
      'name: handoff\ndescription: 交接\ntags: [验收, "step one"]',
    ]) {
      const content = `---\n${fields}\n---\n# 交接\n- [核对](./references/核对.md#数量)\n- [返回](#交接)\n`.replaceAll("\n", "\r\n");
      const notes = "# 数量\n请对照[单位](./单位.txt) [数量](#数量)核实。";
      const { ctx, files, volume } = inline({ ...main, content }, { ...reference, content: notes },
        { path: "references/单位.txt", kind: "reference", content: "以件为单位。" });
      await skillSnapshot(ctx, selection, files);
      expect(Object.values(volume.finish().files)).toEqual(expect.arrayContaining([content, notes, "以件为单位。"]));
    }
  });

  it("keeps a completed status separate from a period in the title and Markdown", async () => {
    const title = "完成_本期";
    const selected = await select([...row.slice(0, 3), title, ...row.slice(4)]);
    expect(selected.label).toContain(title);
    const content = "# 完成_本期\r\n- 已完成\r\n- 本周安排\r\n";
    const { ctx, files, volume } = inline({ ...main, content });
    await skillSnapshot(ctx, selected, files);
    expect(volume.finish().files[`skill/${versionId}/skill.txt`]).toBe(content);
  });

  it("suppresses sensitive labels and rejects their original text anywhere in the version", async () => {
    const selection = await select();
    for (const label of ["私密", "保密", "机密", "绝密", "成本", "私 密", "Private", "CONFIDENTIAL", "restricted",
      "底_价", "返-利", "供＿应-商", "密\u034f钥", "成\u0301本", "私\ufe0f聊",
      "成_本期", "完成_本", "完成\u0301_本期", "完成\u200b_本期",
      "Cost", "purchase_price", "ｐｒｉｖａｔｅ", "hf_" + "x".repeat(20), "a".repeat(32)]) {
      const listed = await select([...row.slice(0, 3), label, ...row.slice(4)]);
      expect(listed.label).toMatch(/^企业技能 ·/);
      const { ctx, files, volume } = inline(main, { ...reference, content: `说明。\n${label}.\n` });
      await expect(skillSnapshot(ctx, selection, files), label).rejects.toMatchObject({ status: 422 });
      expect(volume.fileCount).toBe(0);
    }
  });

  it("checks fragments before removing local links and checks the original filenames too", async () => {
    const selection = await select();
    for (const fragment of ["底 价", "底_价", "私-聊", "采\u034f购价", "密\u{e0100}钥"]) {
      const { ctx, files, volume } = inline({ ...main, content: "[说明](./references/核对.md#" + fragment + ")" }, reference);
      await expect(skillSnapshot(ctx, selection, files)).rejects.toMatchObject({ status: 422 });
      expect(volume.fileCount).toBe(0);
    }
    const unsafe = inline({ ...main, content: "说明。" }, { ...reference, path: "references/底_价.md" });
    await expect(skillSnapshot(unsafe.ctx, selection, unsafe.files)).rejects.toMatchObject({ status: 422 });
    expect(unsafe.volume.fileCount).toBe(0);
  });

  it("hides joined credentials in labels and refuses the complete version without quoting the match", async () => {
    const selection = await select();
    const placeholder = (await select([...row.slice(0, 3), null, ...row.slice(4)])).label;
    for (const joined of [
      "A_hf_" + "0".repeat(20) + "-B", "A-AKIA" + "X".repeat(16) + "_B",
      "A__lin_api_" + "0".repeat(20), "A-ｎｐｍ＿" + "０".repeat(20), "A_ghp_" + "X".repeat(16) + ".",
      ["A_eyJ00000", "", "0000", "0000", "0000-B"].join("."),
    ]) {
      expect(joined.length).toBeLessThan(32);
      const listed = await select([...row.slice(0, 3), joined, ...row.slice(4)]);
      expect(listed.label === placeholder).toBe(true);
      const { ctx, files, volume } = inline(main, { ...reference, content: `说明。\n${joined}\n` });
      await expect(skillSnapshot(ctx, selection, files)).rejects.toMatchObject({
        status: 422, message: expect.not.stringContaining(joined),
      });
      expect(volume.fileCount).toBe(0);
    }
    const path = "references/X-hf_" + "0".repeat(20) + ".md";
    const unsafe = inline({ ...main, content: "说明。" }, { ...reference, path });
    await expect(skillSnapshot(unsafe.ctx, selection, unsafe.files)).rejects.toMatchObject({ status: 422 });
    expect(unsafe.volume.fileCount).toBe(0);
  });

  it("keeps ordinary compound names and short near-matches intact", async () => {
    const title = "A_hf_check-list_2026";
    const selected = await select([...row.slice(0, 3), title, ...row.slice(4)]);
    expect(selected.label).toContain(title);
    const path = "references/co_study-1.md";
    const content = `# ${title}\r\nGH_summary-line_2。\r\n- [Guide](${path}#step_one)\r\n`;
    const { ctx, files, volume } = inline({ ...main, content }, { ...reference, path });
    await skillSnapshot(ctx, selected, files);
    expect(volume.finish().files[`skill/${versionId}/skill.txt`]).toBe(content);
  });

  it("denies ambiguous metadata, missing or external references and active text even in secondary documents", async () => {
    const selection = await select();
    for (const content of [
      "---\ntags: [验收, 私密]\n---\n", "---\ntags: [验收, {tool: run}]\n---\n", "---\ntags:\n  - &a abc\n---\n",
      "---\ntags: [验收]\ntags: []\n---\n", "---\ntags: [验收]\nhooks: true\n---\n",
      "[x](./缺失.txt#数量)", "[x](../SKILL.md)", "[x](SKILL.md)", "[x](./核对.md?target=other)",
      "[x](#标题/../other)", "[x](#标题", "[x](//example.invalid)", "[x](\nother.md)", "[x]: other.md",
      "[x](javascript:alert(1))", "[x](./%2e%2e/other.md)", "example.invalid", "运行 scripts/check.py",
      "curl localhost", "- wget example", "bash commands", "powershell -Command Get-Date", "echo hello",
      "npm run verify", "python3 -c 'print(1)'", "Invoke-WebRequest localhost", "fetch('endpoint')",
      "nc localhost 9000", "fetch localhost", "eval 'ls'", "printenv", "ls -la", "Get-ChildItem", "执行脚本",
      "console.log(1)", "import os", "    这是缩进代码", "~~~\n说明\n~~~", "`echo hello`", "```text\nabc\n```",
    ]) {
      const { ctx, files, volume } = inline(main, { ...reference, content });
      await expect(skillSnapshot(ctx, selection, files), content).rejects.toMatchObject({ status: 422 });
      expect(volume.fileCount).toBe(0);
    }
  });

  it("preserves exact native text and version identity while emitting only inert generated names", async () => {
    const selection = await select();
    const { ctx, files, volume } = view([row], [record]);
    await skillSnapshot(ctx, selection, files);
    const result = volume.finish();
    const folder = `skill/${versionId}/`;
    expect(result.files[folder + "skill.txt"]).toBe(main.content);
    expect(result.files[folder + "file-2.txt"]).toBe(reference.content);
    expect(JSON.parse(result.files[folder + "version.json"] as string)).toEqual({
      skillId, versionId, revisionNumber: 3,
      files: [{ ...inventory[0], originalPath: main.path, path: folder + "skill.txt" },
        { ...inventory[1], originalPath: reference.path, path: folder + "file-2.txt" }],
    });
    expect(result.manifestFiles).toHaveLength(3);
    expect(ctx.storage.getObject).not.toHaveBeenCalled();
    const rebuilt = createVolume("skill", false);
    const second = view([row], [[inventory, sha256(main.content), null, [...bodies].reverse()]]);
    await skillSnapshot(second.ctx, selection, rebuilt.forItem(versionId));
    expect(rebuilt.finish().manifestFiles).toEqual(result.manifestFiles);
  });

  it("rejects incomplete or mixed inventories, unsafe paths and non-transferable bodies as one unit", async () => {
    const selection = await select();
    const unsafe = [
      { path: "../outside.md" }, { path: "tests/input.md" }, { path: "config.txt" }, { path: "key.pem" },
      { kind: "script" }, { executable: true }, { encoding: "base64" }, { content: "底价" },
      { content: "https://example.invalid" }, { content: "<script>" }, { content: "api_key: withheld" },
      { content: "私聊" }, { content: "---\nmetadata: {}\n---\n" }, { content: "![x](../outside)" },
      { content: "supplier" }, { content: "  =HYPERLINK()" }, { content: "env: production" },
    ].map(change => {
      const file = { ...reference, ...change };
      return [[inventory[0], { path: file.path, kind: file.kind }], sha256(main.content), null, [main, file]];
    });
    for (const damaged of [
      [inventory, sha256(main.content), null, [main]], [inventory, sha256("changed"), null, bodies],
      [inventory, sha256(main.content), null, [main, main]], [[], sha256(""), null, []],
      [[inventory[0], { ...inventory[1], executable: true }], sha256(main.content), null, bodies], ...unsafe,
    ]) {
      const { ctx, files, volume } = view([row], [damaged]);
      await expect(skillSnapshot(ctx, selection, files)).rejects.toMatchObject({ status: 422 });
      expect(volume.fileCount).toBe(0);
    }
  });

  it("requires a complete on-disk native package with bound keys and byte-for-byte integrity", async () => {
    const selection = await select(packaged);
    const verifyDurable = vi.fn<ReturnType<typeof skillPackageStore>["verifyDurable"]>(
      async (_tenant, _id, _signal, check) => check!("scratch", manifest),
    );
    vi.mocked(skillPackageStore).mockReturnValue({ verifyDurable } as unknown as ReturnType<typeof skillPackageStore>);
    vi.mocked(readFile).mockResolvedValueOnce(Buffer.from(main.content)).mockResolvedValueOnce(Buffer.from(reference.content));
    const good = view([packaged], [packageRecord], [[receipt]]);
    await skillSnapshot(good.ctx, selection, good.files);
    expect(good.volume.fileCount).toBe(3);
    expect(verifyDurable).toHaveBeenCalledWith(companyId, packageId, expect.any(AbortSignal), expect.any(Function));
    expect(good.statements.at(-1)?.sql).toContain('"restore" is null');
    expect(good.statements.at(-1)?.sql).toContain('"upload" is null');
    expect(good.statements.at(-1)?.sql).toMatch(/for share$/);
    vi.mocked(readFile).mockResolvedValueOnce(Buffer.from(main.content.replace("交接", "替换")));
    const corrupt = view([packaged], [packageRecord], [[receipt]]);
    await expect(skillSnapshot(corrupt.ctx, selection, corrupt.files)).rejects.toMatchObject({ status: 422 });
    expect(corrupt.volume.fileCount).toBe(0);
    const remapped = view([packaged], [[inventory, sha256(main.content), mapped.slice(1), []]], [[receipt]]);
    await expect(skillSnapshot(remapped.ctx, selection, remapped.files)).rejects.toMatchObject({ status: 422 });
    expect(readFile).toHaveBeenCalledTimes(3);
    const alias = [{ ...mapped[0], sourcePath: "../other" }, mapped[1]];
    const wrongSource = view([packaged], [[inventory, sha256(main.content), alias, []]], [[receipt]]);
    await expect(skillSnapshot(wrongSource.ctx, selection, wrongSource.files)).rejects.toMatchObject({ status: 422 });
    for (const changed of [null, { ...receipt, provider: "s3" }, { ...receipt, archiveKey: id(10) + "/other" },
      { ...receipt, durable: undefined }, { ...receipt, durable: false }, { ...receipt, manifestSha256: "" }]) {
      const missing = view([packaged], [packageRecord], [[changed]]);
      await expect(skillSnapshot(missing.ctx, selection, missing.files)).rejects.toMatchObject({ status: 422 });
    }
    expect(verifyDurable).toHaveBeenCalledTimes(3);
    verifyDurable.mockRejectedValueOnce(new Error(receipt.manifestKey));
    const failed = view([packaged], [packageRecord], [[receipt]]);
    await expect(skillSnapshot(failed.ctx, selection, failed.files)).rejects.toMatchObject({
      status: 422, message: expect.not.stringContaining(receipt.manifestKey),
    });
  });

  it("stops after a lock wait or an original read reaches the exact session or read-only deadline", async () => {
    const selection = await select(packaged);
    const locked = view([packaged], [packageRecord], [[receipt]]);
    locked.ctx.now = vi.fn().mockResolvedValueOnce(new Date(1000)).mockResolvedValue(new Date(5000));
    await expect(skillSnapshot(locked.ctx, selection, locked.files)).rejects.toMatchObject({ status: 404 });
    expect(skillPackageStore).not.toHaveBeenCalled();
    const inline = view([row], [record]);
    inline.ctx.now = vi.fn().mockResolvedValueOnce(new Date(1000)).mockResolvedValue(new Date(5000));
    await expect(skillSnapshot(inline.ctx, await select(), inline.files)).rejects.toMatchObject({ status: 404 });
    expect(inline.volume.fileCount).toBe(0);
  });

  it("preserves the original database failure for the outer mapper without querying an aborted transaction", async () => {
    const selected = await select(packaged);
    const aborted = Object.assign(new Error("aborted"), { code: "25P02" });
    for (const code of ["42501", "55P03", "40P01", "40001", "57014", "XX000"]) {
      const failure = Object.assign(new Error("query failed"), { code });
      for (const attempt of [view([packaged], failure), view([packaged], [packageRecord], failure)]) {
        attempt.ctx.now = vi.fn().mockResolvedValueOnce(new Date(1000)).mockRejectedValue(aborted);
        await expect(skillSnapshot(attempt.ctx, selected, attempt.files)).rejects.toMatchObject({ cause: failure });
        expect(attempt.ctx.now).toHaveBeenCalledTimes(1);
        expect(attempt.volume.fileCount).toBe(0);
      }
    }
    // The native verifier also reads the package descriptor on the same connection.
    const failure = Object.assign(new Error("descriptor"), { code: "57014" });
    const verifyDurable = vi.fn().mockRejectedValue(failure);
    vi.mocked(skillPackageStore).mockReturnValue({ verifyDurable } as unknown as ReturnType<typeof skillPackageStore>);
    const { ctx, files, volume } = view([packaged], [packageRecord], [[receipt]]);
    ctx.now = vi.fn().mockResolvedValueOnce(new Date(1000)).mockResolvedValueOnce(new Date(1001)).mockRejectedValue(aborted);
    await expect(skillSnapshot(ctx, selected, files)).rejects.toBe(failure);
    expect(ctx.now).toHaveBeenCalledTimes(2);
    expect(volume.fileCount).toBe(0);
  });

  it("rechecks the live deadline on package timeout and storage failure before exposing an original error", async () => {
    const selected = await select(packaged);
    const verifyDurable = vi.fn<ReturnType<typeof skillPackageStore>["verifyDurable"]>();
    vi.mocked(skillPackageStore).mockReturnValue({ verifyDurable } as unknown as ReturnType<typeof skillPackageStore>);
    const errors = [
      new DOMException("timeout", "TimeoutError"), new Error(receipt.manifestKey),
      ...["EPERM", "E2BIG"].map(code => Object.assign(new Error(receipt.archiveKey), { code })),
    ];
    for (const error of errors) {
      for (const expired of [true, false]) {
        const { ctx, files, volume } = view([packaged], [packageRecord], [[receipt]]);
        verifyDurable.mockImplementationOnce(async () => {
          ctx.now = async () => new Date(expired ? 5000 : 4999);
          throw error;
        });
        await expect(skillSnapshot(ctx, selected, files)).rejects.toMatchObject({
          status: expired ? 404 : 422, message: expect.not.stringContaining(error.message),
        });
        expect(volume.fileCount).toBe(0);
      }
    }
    expect(verifyDurable).toHaveBeenCalledTimes(errors.length * 2);
  });

  it("preserves a request cancellation during verification for the outer timeout handler", async () => {
    const selected = await select(packaged);
    const { ctx, files, volume } = view([packaged], [packageRecord], [[receipt]]);
    const controller = new AbortController();
    const verifyDurable = async () => {
      controller.abort();
      throw new Error(receipt.manifestKey);
    };
    vi.mocked(skillPackageStore).mockReturnValue({ verifyDurable } as unknown as ReturnType<typeof skillPackageStore>);
    await expect(skillSnapshot({ ...ctx, signal: controller.signal }, selected, files))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(volume.fileCount).toBe(0);
  });

  it("reports volume overflow and aborts without attempting recovery or returning partial originals", async () => {
    const selection = await select();
    const { ctx, files, volume } = view([row], [record]);
    await expect(skillSnapshot(ctx, selection, { ...files, remainingFiles: 2 })).rejects.toMatchObject({ status: 413 });
    expect(volume.fileCount).toBe(0);
    const stopped = { ...ctx, signal: AbortSignal.abort(new Error("cancelled")) };
    await expect(skillSnapshot(stopped, selection, files)).rejects.toThrow("cancelled");
    expect(skillPackageStore).not.toHaveBeenCalled();
  });
});
