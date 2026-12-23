import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "@paperclipai/shared/customer-success";
import {
  ASSISTANT_ARTIFACT_MAX_BYTES, ASSISTANT_TEMPLATES, assistantPackageSchema,
  assistantSelectionSchema, parseAssistantArtifact, parseAssistantJson, type AssistantArtifact,
} from "@paperclipai/shared/validators/assistant-artifact";
import { verifyAssistantArtifact } from "./artifact.js";
import { buildAssistantPackage } from "./package.js";

const input = {
  delegationId: "00000000-0000-4000-8000-000000000001",
  expiresAt: "2030-01-01T10:00:00.000Z",
  template: "csv_import" as const, checks: ["headers", "rows"],
};
const pack = buildAssistantPackage(input);
const candidate: AssistantArtifact = {
  version: 1, delegationId: pack.delegationId, packageDigest: pack.packageDigest,
  fileName: "candidate.txt", content: "重复列名应暂停导入。\n空行应提示原行号。",
  diff: "- 略过空行\n+ 标注空行", toolName: "文本助手", toolVersion: "1.2.3",
  evidence: ["按表头和空行要求逐项推演，未运行测试。"],
};
const raw = JSON.stringify(candidate);
const digest = (data: unknown) => createHash("sha256").update(canonicalJson(data)).digest("hex");

describe("anonymous manual package", () => {
  it("only projects public fields and binds the exact instructions to the receipt", () => {
    const source = { ...input, issueId: "private", notes: "private", task: "private", companyId: "private" };
    expect(buildAssistantPackage(source)).toEqual(pack);
    expect(JSON.stringify(pack)).not.toContain("private");
    expect(pack.requirements).toEqual([
      ASSISTANT_TEMPLATES.csv_import.checks.headers, ASSISTANT_TEMPLATES.csv_import.checks.rows,
    ]);
    const { packageDigest, ...publicFields } = pack;
    expect(packageDigest).toBe(digest(publicFields));
    expect(assistantPackageSchema.safeParse({ ...pack, task: "private" }).success).toBe(false);
    expect(assistantPackageSchema.safeParse({ ...pack, requirements: ["private"] }).success).toBe(false);
    expect(assistantPackageSchema.safeParse({ ...pack, prohibited: [] }).success).toBe(false);
    expect(assistantPackageSchema.safeParse({ ...pack, returnFormat: "private" }).success).toBe(false);
  });

  it("permits only unique checks from the selected template", () => {
    const purchase = buildAssistantPackage({
      ...input, template: "purchase_arrival", checks: ["batches", "inspection"],
    });
    expect(purchase.task).toBe(ASSISTANT_TEMPLATES.purchase_arrival.task);
    expect(purchase.packageDigest).not.toBe(pack.packageDigest);
    expect(assistantPackageSchema.parse(purchase)).toEqual(purchase);
    for (const checks of [[], ["batches"], ["rows", "rows"], ["constructor"], ["__proto__"], ["private"]]) {
      expect(assistantSelectionSchema.safeParse({ template: input.template, checks }).success).toBe(false);
      expect(() => buildAssistantPackage({ ...input, checks })).toThrow("任务包参数无效");
    }
    expect(() => buildAssistantPackage({ ...input, delegationId: "private" })).toThrow("任务包参数无效");
    expect(() => buildAssistantPackage({ ...input, expiresAt: "private" })).toThrow("任务包参数无效");
  });

  it("the embedded format is a usable JSON skeleton after copying the binding fields", () => {
    const example = JSON.parse(pack.returnFormat.split("\n")[1]);
    expect(parseAssistantArtifact(JSON.stringify({
      ...example, delegationId: pack.delegationId, packageDigest: pack.packageDigest,
    }))).toMatchObject({ version: 1, fileName: "candidate.txt" });
  });
});

describe("manual candidate boundary", () => {
  it("preserves text and evidence as claims, with a canonical independent review digest", () => {
    const result = { artifact: candidate, artifactDigest: digest(candidate) };
    expect(verifyAssistantArtifact(raw, pack)).toEqual(result);
    const reordered = Object.fromEntries(Object.entries(candidate).reverse());
    const formatted = JSON.stringify(reordered, null, 2).replace("列", "\\u5217");
    expect(parseAssistantArtifact(formatted)).toEqual(candidate);
    expect(verifyAssistantArtifact(formatted, pack)).toEqual(result);
    expect(verifyAssistantArtifact(JSON.stringify(reordered), pack)).toEqual(result);
    for (const edit of [{ content: "修改候选" }, { diff: undefined }, { evidence: ["未测试"] },
      { toolName: "其他助手" }, { toolVersion: "2" }]) {
      const updated = verifyAssistantArtifact(JSON.stringify({ ...candidate, ...edit }), pack);
      expect(updated).not.toBeNull();
      expect(updated?.artifactDigest).not.toBe(result.artifactDigest);
    }
  });

  it("requires the server-rebuilt package, delegation and precise output shape", () => {
    const another = buildAssistantPackage({ ...input, delegationId: "00000000-0000-4000-8000-000000000002" });
    expect(verifyAssistantArtifact(raw, another)).toBeNull();
    expect(verifyAssistantArtifact(raw, { ...pack, expiresAt: "2030-01-01T10:01:00.000Z" })).toBeNull();
    expect(verifyAssistantArtifact(raw, { ...pack, directory: "output", task: "private" })).toBeNull();
    for (const edit of [
      { delegationId: another.delegationId }, { packageDigest: another.packageDigest }, { version: 2 },
      { fileName: "other.txt" }, { fileName: "../candidate.txt" }, { fileName: "candidate.txt.exe" },
      { userId: "private" }, { passed: true }, { artifactDigest: digest(candidate) }, { script: "run" },
      { evidence: [] }, { evidence: ["未测试", " 未测试 "] }, { evidence: [{ passed: true }] },
      { content: "" }, { content: "  \n " }, { diff: null }, { evidence: ["第一行\n第二行"] },
      { toolName: "a\nb" }, { toolVersion: "" },
    ]) expect(verifyAssistantArtifact(JSON.stringify({ ...candidate, ...edit }), pack)).toBeNull();
  });

  it("rejects ambiguous JSON in the file and command, preserving legal whitespace and escapes", () => {
    const command = { action: "import", raw, detail: { controls: 'a  b "test" [  ]' } };
    expect(parseAssistantJson(JSON.stringify(command, null, 2))).toEqual(command);
    for (const invalid of [
      "\uFEFF" + raw, raw + "{}", raw.slice(1), raw.replace('"version":1', '"version":1.0'),
      raw.replace('{"version"', '{"version":2,"version"'),
      raw.replace('{"version"', '{"\\u0076ersion":1,"version"'),
      raw.replace("空行", "\\ud800"), raw.replace("空行", "\uFFFD"),
      raw.replace('{"version"', '{"__proto__":{},"version"'),
    ]) expect(parseAssistantArtifact(invalid)).toBeNull();
    expect(parseAssistantJson('{"a":{"x":1,"\\u0078":1}}')).toBeNull();
    expect(parseAssistantJson('{"n":9007199254740993}')).toBeNull();
    expect(parseAssistantJson("[".repeat(9000) + "]".repeat(9000))).toBeNull();
    expect(parseAssistantJson(" ".repeat(72 * 1024) + "{}")).toBeNull();
    expect(parseAssistantJson(JSON.stringify(Array(500).fill(1)))).toBeNull();
  });

  it("keeps ordinary sentences and version numbers intact", () => {
    const text = 'Check the CSV. Preserve "item  name".\n+ Flag empty rows.\n1.检查列名\n2.检查重复行';
    expect(parseAssistantArtifact(JSON.stringify({ ...candidate, content: text }))?.content).toBe(text);
  });

  it("screens every untrusted text field, including invisible controls and embedded credentials", () => {
    for (const value of [
      "正文\u0000", "备注\u202E", "说明\u200B", "内容\t额外", "内容\r变更", "内容\uFE0F",
      "https://example.invalid", "www.example.invalid", "链接 example.invalid", "javascript:alert(1)",
      "ＨＴＴＰ：地址", "[查看](#link)", "<a>跳转</a>", "&#60;script&#62;", "file:///private",
      "D:\\private", "/private", "demo@example.invalid", "138 0000 0000", "账号：示例", "姓名：示例",
      "私钥", "password:placeholder", "API KEY:placeholder", "Bearer placeholder", "前缀 sk-" + "x".repeat(15),
      "passphrase placeholder", "测试地址 例子.中国", "前缀 " + "x".repeat(40),
    ]) {
      for (const field of ["content", "diff", "toolName", "toolVersion", "evidence"]) {
        const edited = { ...candidate, [field]: field === "evidence" ? [value] : value };
        expect(parseAssistantArtifact(JSON.stringify(edited)), field + " failed screening").toBeNull();
      }
    }
  });

  it("bounds the original UTF-8 bytes and individual fields before storage", () => {
    const fullSize = raw.padEnd(ASSISTANT_ARTIFACT_MAX_BYTES - Buffer.byteLength(raw) + raw.length);
    expect(parseAssistantArtifact(fullSize)).toEqual(candidate);
    expect(parseAssistantArtifact(fullSize + " ")).toBeNull();
    for (const edit of [
      { content: "行".repeat(5462) }, { diff: "差".repeat(2731) }, { evidence: ["证".repeat(171)] },
      { evidence: Array.from({ length: 9 }, (_, i) => String(i)) },
      { toolName: "助".repeat(22) }, { toolVersion: "版".repeat(11) },
    ]) expect(parseAssistantArtifact(JSON.stringify({ ...candidate, ...edit }))).toBeNull();
  });
});
