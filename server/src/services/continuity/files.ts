import { createHash } from "node:crypto";
import { looksLikeCredentialJwt } from "@paperclipai/adapter-utils/command-redaction";
import {
  CONTINUITY_MAX_BYTES, CONTINUITY_MAX_FILES, continuityManifestFileSchema, looksLikeCredentialToken,
  type CompanyPortabilityFileEntry, type ContinuityKind, type ContinuityManifestFile,
} from "@paperclipai/shared";
import { HttpError, unprocessable } from "../../errors.js";

export function volumeLimit() {
  return new HttpError(413, "本卷超出处理上限，请减少选择并分卷导出。单项过大请联系企业负责人。", {
    code: "CONTINUITY_VOLUME_LIMIT",
  });
}

export function sha256(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

// Both readers pass NFKC text. Fold separators after Han characters only
// for this check. Path, English and credential checks keep their boundaries.
export function containsRestrictedText(text: string) {
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/u.test(text)) return true;
  // Keep a cell, list or title break between the verb 完成 and a period
  // heading. Bare 成 or 本 and marks in the gap still need full screening.
  const periodBreak = /(完成)(?:[\t_-]|\r?\n(?: {0,3}- {1,4})?)(?=本[期日周月季年])/g;
  const compact = text.replace(periodBreak, "$1|").replace(/(\p{Script=Han})[\s\p{M}\p{Pc}\p{Dash}]+/gu, "$1");
  return /(?:密钥|私钥|口令|密码|凭据|令牌|私聊|私密|保密|机密|绝密|底价|返利|成本|进价|采购价|供应商|受限|系统提示词)/.test(compact);
}

// A JWT header starts with a JSON object or whitespace. Skip speculative
// decoding and JSON parsing at each offset in ordinary dotted identifiers.
const jwtInitials = new Set(Array.from("{ \t\r\n", char => Buffer.from(char).toString("base64url")[0]));

// Check normalized text only. Separators may join a label to a credential
// or be part of the credential itself, so keep overlapping starts and ends.
export function containsCredential(text: string) {
  if (/[A-Za-z0-9_+/=-]{32,}/.test(text)) return true;
  // The long-run check bounds each component to 31 bytes. A compact
  // five-part value can have an empty second part and short remaining parts.
  // Look ahead without consuming another possible start inside the name.
  const starts = /(?<![A-Za-z0-9])(?=([A-Za-z]{2}[A-Za-z0-9_-]{0,29})((?:\.[A-Za-z0-9_-]{8,31}){2}|\.(?:\.[A-Za-z0-9_-]{1,31}){3})?)/g;
  for (const match of text.matchAll(starts)) {
    const word = match[1]!;
    if (match[2]) {
      const dotted = word + match[2];
      // For the empty-key form use only the native text-prefix fast path.
      const candidate = match[2].startsWith("..")
        ? word.startsWith("eyJ")
        : word.length >= 8 && jwtInitials.has(word[0]);
      if (looksLikeCredentialToken(dotted) || (candidate && looksLikeCredentialJwt(dotted))) return true;
    }
    for (let end = word.length; end >= 12; end--) {
      if (end !== word.length && (word[end] === word[end - 1] || !/[_-]/.test(word[end]!))) continue;
      if (looksLikeCredentialToken(word.slice(0, end))) return true;
    }
  }
  return false;
}

export type ContinuityFiles = {
  readonly remainingBytes: number;
  readonly remainingFiles: number;
  add(path: string, entry: CompanyPortabilityFileEntry): void;
  json(path: string, value: unknown): void;
};

function invalidFile() {
  return unprocessable("文件或清单无法核对，请检查原件后重新选择。");
}

// The second pass computes the same metadata without retaining file bodies.
// Each projector may contribute files only under the current selection.
export function createVolume(kind: ContinuityKind, retain: boolean) {
  const files: Record<string, CompanyPortabilityFileEntry> = {};
  const entries = new Map<string, ContinuityManifestFile>();
  let totalBytes = 0;

  function forItem(id: string): ContinuityFiles {
    const prefix = `${kind}/${id}/`;
    function add(path: string, entry: CompanyPortabilityFileEntry) {
      if (!path.startsWith(prefix) || entries.has(path)) throw invalidFile();
      if (entries.size >= CONTINUITY_MAX_FILES) throw volumeLimit();
      const available = CONTINUITY_MAX_BYTES - totalBytes;
      let body: string | Buffer;
      if (typeof entry === "string") {
        if (Buffer.byteLength(entry) > available) throw volumeLimit();
        body = entry;
      } else {
        if (entry.encoding !== "base64" || typeof entry.data !== "string") throw invalidFile();
        if (entry.data.length > 4 * Math.ceil(available / 3)) throw volumeLimit();
        body = Buffer.from(entry.data, "base64");
        if (body.length > available) throw volumeLimit();
        if (body.toString("base64") !== entry.data) throw invalidFile();
      }
      const bytes = Buffer.byteLength(body);
      const item = continuityManifestFileSchema.safeParse({ path, bytes, sha256: sha256(body) });
      if (!item.success) throw invalidFile();
      entries.set(path, item.data);
      totalBytes += bytes;
      if (retain) files[path] = typeof entry === "string" ? entry : { ...entry };
    }
    return {
      get remainingBytes() { return CONTINUITY_MAX_BYTES - totalBytes; },
      get remainingFiles() { return CONTINUITY_MAX_FILES - entries.size; },
      add,
      json(path, value) {
        const text = JSON.stringify(value);
        if (text === undefined) throw invalidFile();
        add(path, text);
      },
    };
  }

  return {
    forItem,
    get fileCount() { return entries.size; },
    finish() {
      const manifestFiles = [...entries.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
      return { files, manifestFiles, totalBytes };
    },
  };
}
