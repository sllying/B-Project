import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, asc, DrizzleQueryError, eq, gt, isNull, sql } from "drizzle-orm";
import {
  activityLog, companySkills as skills, companySkillVersions as versions,
  companySkillRepositorySnapshots as packages, type Db, type SkillPackageStorageReceipt,
} from "@paperclipai/db";
import {
  CONTINUITY_MAX_BYTES, CONTINUITY_PAGE_SIZE, companySkillFileInventoryEntrySchema,
  companySkillVersionFileInventoryEntrySchema,
  splitFrontmatterBlock, type CompanySkillVersionFileInventoryEntry as SkillFile,
  type ContinuityCatalogInput, type ContinuityCatalogItem, type ContinuitySelection,
} from "@paperclipai/shared";
import { badRequest, HttpError, unprocessable } from "../../errors.js";
import { redactSensitiveText } from "../../redaction.js";
import { isManualOnly } from "../agent-invokability.js";
import { withFreshAuthorizationReads } from "../authorization-read-scope.js";
import { invisible } from "../coordination/context.js";
import { skillAccessService } from "../skill-access.js";
import { skillPackageStore, skillVersionUsesWholePackage } from "../skill-package-store.js";
import { assertSkillSnapshotPath, skillSnapshotHash } from "../skill-snapshot.js";
import { postgresErrorCode } from "../transient-lock-contention.js";
import type { ContinuityContext } from "./context.js";
import { containsCredential, containsRestrictedText, sha256, volumeLimit, type ContinuityFiles } from "./files.js";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const unavailable = () => unprocessable("技能原件不可用、无法完整核验或含不可转移的内容。请核对原件后重新选择。");

// Admission sets the earliest of the session and contract deadlines. A lock
// wait may have consumed the remaining lifetime before storage is opened.
async function remainingTime(ctx: ContinuityContext) {
  ctx.signal.throwIfAborted();
  const ms = Date.parse(ctx.accessExpiresAt ?? "") - (await ctx.now()).getTime();
  if (!Number.isFinite(ms) || ms <= 0) throw invisible();
  ctx.signal.throwIfAborted();
  return ms;
}

// A detached repository, fork or installed release can also be editable. Require
// the same revision-one evidence as native private ownership, but only a direct
// human creation, never a fork. Private creations omit the public slug.
function originalCreation() {
  return sql`exists (
    select 1 from ${versions} as origin
    join ${activityLog} on ${activityLog.companyId} = origin.company_id
      and ${activityLog.entityType} = 'company_skill' and ${activityLog.entityId} = origin.company_skill_id::text
      and ${activityLog.action} = 'company.skill_created' and ${activityLog.actorType} = 'user'
      and ${activityLog.actorId} = origin.author_user_id and ${activityLog.agentId} is null and ${activityLog.runId} is null
      and ${activityLog.details}->>'versionId' = origin.id::text and ${activityLog.details}->>'slug' is not null
      and ${activityLog.details}->>'sourceIssueId' is null
    where origin.company_id = ${skills.companyId} and origin.company_skill_id = ${skills.id}
      and origin.revision_number = 1 and origin.author_agent_id is null
      and origin.author_user_id not in ('', 'local-board')
      and origin.repository_snapshot_id is null and origin.repository_skill_path is null and origin.release_id is null
    for share)`;
}

async function currentVersions(ctx: ContinuityContext, query: { after?: string; id?: string }) {
  ctx.signal.throwIfAborted();
  if (!isManualOnly() || !ctx.sessionId || !ctx.userId || ctx.userId === "local-board" || ctx.role !== "owner"
    || ctx.member.role !== ctx.role || ctx.member.userId !== ctx.userId || ctx.generation !== ctx.member.generation) {
    throw invisible();
  }
  const access = skillAccessService(ctx.tx as unknown as Db, {
    type: "board", source: "session", userId: ctx.userId, sessionId: ctx.sessionId,
    companyIds: [ctx.companyId], ignoreInstanceAdmin: true,
  });
  const shared = await withFreshAuthorizationReads(() => access.condition(ctx.companyId, "shared"));
  // Keep the catalog body-free. xmin binds the selection to these precise rows
  // even when an edit preserves currentVersionId. Both passes lock them through
  // the P2 session check. No historical child can be addressed independently.
  return ctx.tx.select({
    id: versions.id, skillId: skills.id, revision: versions.revisionNumber,
    title: sql<string | null>`case when length(${skills.name}) <= 80 then ${skills.name} end`,
    skillStamp: sql<string>`${skills}.xmin::text`, versionStamp: sql<string>`${versions}.xmin::text`,
    packageId: versions.packageSnapshotId,
    packageHash: sql<string | null>`(select ${packages.contentHash} from ${packages}
      where ${packages.companyId} = ${skills.companyId} and ${packages.id} = ${versions.packageSnapshotId})`,
  }).from(skills).innerJoin(versions, and(
    eq(versions.companyId, skills.companyId), eq(versions.companySkillId, skills.id),
    eq(versions.id, skills.currentVersionId),
  )).where(and(
    eq(skills.companyId, ctx.companyId), shared, eq(skills.sharingScope, "company"),
    sql`current_user = 'bproject_app' and current_setting('bproject.user_id', true) = ${ctx.userId}
      and clock_timestamp() < ${ctx.accessExpiresAt}::timestamptz
      and (select coordination.generation(${ctx.companyId}::uuid, array['owner'])) = ${ctx.generation}::uuid`,
    eq(skills.sourceType, "managed"), eq(skills.metadata, { sourceKind: "managed" }),
    sql`${skills.key} = 'company/' || ${skills.companyId}::text || '/' || ${skills.slug}`,
    isNull(skills.sourceLocator), isNull(skills.sourceRef), isNull(skills.accessSourceId),
    isNull(skills.forkedFromSkillId), isNull(skills.forkedFromCompanyId), isNull(skills.publicShareToken),
    isNull(versions.repositorySnapshotId), isNull(versions.repositorySkillPath), isNull(versions.authorAgentId),
    isNull(versions.releaseId), isNull(versions.releaseName), isNull(versions.releasedAt),
    gt(versions.revisionNumber, 0), originalCreation(),
    query.after ? gt(skills.id, query.after) : undefined, query.id ? eq(versions.id, query.id) : undefined,
  )).orderBy(asc(skills.id)).limit(query.id ? 1 : CONTINUITY_PAGE_SIZE + 1).for("share");
}

type Version = Awaited<ReturnType<typeof currentVersions>>[number];

function item(ctx: ContinuityContext, row: Version): ContinuityCatalogItem {
  const version = sha256(JSON.stringify(["skill", ctx.companyId, ctx.viewerRevision, row.skillId, row.id,
    row.revision, row.skillStamp, row.versionStamp, row.packageId, row.packageHash]));
  const title = row.title && /^[\p{L}\p{N} _-]+$/u.test(row.title) && safeText(row.title)
    ? row.title.trim() : "";
  return { id: row.id, version, label: `${title || "企业技能"} · 版本 ${row.revision} · ${row.skillId.slice(0, 8)}` };
}

export async function skillCatalog(ctx: ContinuityContext, input: ContinuityCatalogInput) {
  if (input.kind !== "skill" || (input.cursor !== undefined && !uuid.test(input.cursor))) {
    throw badRequest("请重新读取技能目录。");
  }
  const rows = await currentVersions(ctx, { after: input.cursor });
  return {
    items: rows.slice(0, CONTINUITY_PAGE_SIZE).map(row => item(ctx, row)),
    nextCursor: rows.length > CONTINUITY_PAGE_SIZE ? rows[CONTINUITY_PAGE_SIZE - 1]!.skillId : null,
  };
}

// Only passive, self-contained prose is transferable. Never redact, rewrite
// or skip a file and then describe the result as an intact native version.
function safeText(value: string) {
  const text = value.normalize("NFKC");
  // Screen labels across whitespace, including folded descriptions. Keep the
  // original separators for native credential detection and command redaction.
  const compact = text.replace(/\s+/g, "");
  if (containsRestrictedText(text)
    || /(?:secret|passw(?:or)?d|passphrase|(?:api|access)[_-]?key|credential|bearer|token|private|authorization|cookie|connectionstring|allowed[_-]?tools|system[_-]?prompt)/i.test(compact)
    || /(?:confidential|restricted|supplier|rebate|cost|(?:floor|purchase)[_-]?price)/i.test(compact)
    || /(?:\/\/|(?:https?|ftps?|file|data|javascript|vbscript|mailto|ssh|tel|sms|blob|shell):|www\.|%[\da-f]{2})/i.test(compact)
    || /[\\<@=$\x60{}]|#!|~~~|&&|\|\||&#|&[a-z]+;/i.test(text)
    || /(?:^|[,;\t\r\n]) *(?:["'] *)?[+-] *[a-z]+ *[|(]/i.test(text)
    || /(?:^|\n)[ \t]*(?:env|auth|jwt|pwd|config|settings|hooks?|command|tools?|scripts?|mcpServers|headers|key)[ \t]*[:=]/i.test(text)
    || /[A-Za-z0-9_.-]{32,}/.test(text) || containsCredential(text) || redactSensitiveText(text) !== text) return false;
  return true;
}

function checkPath(file: Pick<SkillFile, "path" | "kind" | "executable" | "encoding">) {
  const name = assertSkillSnapshotPath(file.path);
  if (file.executable || (file.encoding !== undefined && file.encoding !== "utf8")
    || name.length > 240 || name !== name.normalize("NFKC") || !safeText(name)
    || !/^(?:[\p{L}\p{N}_-]+\/)*[\p{L}\p{N}_-]+\.(?:md|txt)$/u.test(name)
    || /(?:^|\/)(?:con|prn|aux|nul|com\d|lpt\d|agents|claude|scripts?|config|settings|tests?|fixtures?|evals?|runs?|keys?|env|auth)(?:[./_-]|$)/i.test(name)
    || (name === "SKILL.md" ? file.kind !== "skill" : file.kind === "skill" || file.kind === "script")) {
    throw unavailable();
  }
}

function simpleTag(raw: string) {
  const value = raw.trim();
  const label = /^(['"]).*\1$/.test(value) ? value.slice(1, -1) : value;
  return /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,63}$/u.test(label);
}

// Native authoring serializes string arrays as indented lists. Accept simple
// flow lists too, but never let a lenient YAML parse discard unknown fields.
function checkFrontmatter(text: string) {
  const lines = text.split("\n");
  const seen = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    const field = /^(name|description|tags):(?:[ \t]+(.*))?$/.exec(line);
    if (!field || seen.has(field[1]!)) throw unavailable();
    seen.add(field[1]!);
    const value = (field[2] ?? "").trim();
    if (field[1] === "tags") {
      if (value) {
        if (!value.startsWith("[") || !value.endsWith("]")) throw unavailable();
        const list = value.slice(1, -1).trim();
        if (list && !list.split(",").every(simpleTag)) throw unavailable();
      } else {
        if (!lines[i + 1]?.startsWith("  - ")) throw unavailable();
        while (lines[i + 1]?.startsWith("  - ")) {
          if (!simpleTag(lines[++i]!.slice(4))) throw unavailable();
        }
      }
    } else if (/^[|>][-+]?$/.test(value)) {
      while (i + 1 < lines.length && (!lines[i + 1] || lines[i + 1]!.startsWith("  "))) i++;
    } else if (!/^[^!&*{[|>\s]/u.test(value)) throw unavailable();
  }
}

// The native installation audit flags network references as warnings. Here
// keep them out even without a URL, along with shell and script instructions.
function activeText(text: string) {
  return /\b(?:curl|wget|fetch|httpie|nc|netcat|ssh|scp|sftp|ftp|webhook|telnet|ping)\b/i.test(text)
    || /\b(?:powershell|pwsh|cmd|bash|zsh|sh|sudo|chmod|echo|rm|eval|exec|printenv|python\d*|node|npm|npx|pnpm|yarn|pip\d*|ruby|perl|git|docker|kubectl)\b/i.test(text)
    || /\binvoke-\w+|\b(?:start|set|get|new|remove|write|out)-(?:process|childitem|item|content|file|object|command|host)\b/i.test(text)
    || /\b\w+[ \t]+--?[a-z]|^[ \t]*(?:[-+*>][ \t]*)?(?:cat|ls|cp|mv|mkdir|touch|whoami|env|grep|source|exit)\b/im.test(text)
    || /\b(?:import|export|function|const|var|let|def|class)\s+\w|\b[a-z_]\w*\(|\b(?:require|print)\s*\(/i.test(text)
    || /\b(?:GET|POST|PUT|DELETE|PATCH)\s+\/|(?:执行|运行)(?:命令|脚本)|调用(?:接口|外部)|外部调用/i.test(text);
}

function checkBody(file: SkillFile, paths: Set<string>) {
  if (!safeText(file.content)) throw unavailable();
  const normalized = file.content.replaceAll("\r\n", "\n");
  if (normalized.startsWith("---\n")) {
    const block = splitFrontmatterBlock(normalized);
    if (!block.hasFrontmatter) throw unavailable();
    checkFrontmatter(block.frontmatterText);
  }
  // Match exact inventory names relative to the document, without resolving
  // traversal, URL escapes or aliases. A fragment never identifies a file.
  const directory = file.path.slice(0, file.path.lastIndexOf("/") + 1);
  const prose = normalized.replace(/\]\(([^()\r\n]{1,481})\)/g, (_, target: string) => {
    const hash = target.indexOf("#");
    if (hash >= 0 && !/^[\p{L}\p{N}_-]+$/u.test(target.slice(hash + 1))) throw unavailable();
    const name = hash < 0 ? target : target.slice(0, hash);
    if (name && !paths.has(directory + name.replace(/^\.\//, ""))) throw unavailable();
    return " ";
  }).normalize("NFKC");
  // Reject unresolved Markdown destinations, bare addresses, code, commands
  // and external calls, including in file descriptions and linked documents.
  if (/\r|^(?: {4}| {0,3}\t)|\]\s*[(\[:]|!\[|\[\[/m.test(prose)
    || /[\p{L}\p{N}-]\.(?:[a-z]{2,}|\p{Script=Han}{2,})|(?:\d+\.){3}\d+|(?:^|\s)[.~]?\//iu.test(prose)
    || activeText(prose)) throw unavailable();
}

function checkReceipt(ctx: ContinuityContext, receipt: SkillPackageStorageReceipt, files: ContinuityFiles) {
  const parts = receipt.archiveKey.split("/");
  if (ctx.storage.provider !== "local_disk" || receipt.provider !== "local_disk"
    || receipt.format !== "tar-gzip-v1" || receipt.durable !== true
    || !/^[a-f0-9]{64}$/.test(receipt.archiveSha256) || !/^[a-f0-9]{64}$/.test(receipt.manifestSha256)
    || parts.length !== 4 || parts[0] !== ctx.companyId || parts[1] !== "skill-packages"
    || !uuid.test(parts[2]!) || parts[3] !== "files.tar.gz"
    || receipt.manifestKey !== `${ctx.companyId}/skill-packages/${parts[2]}/manifest.json`
    || ![receipt.fileCount, receipt.totalBytes, receipt.archiveBytes, receipt.manifestBytes]
      .every(n => Number.isSafeInteger(n) && n > 0)) throw unavailable();
  if (receipt.fileCount + 1 > files.remainingFiles || receipt.totalBytes > files.remainingBytes
    || receipt.archiveBytes > CONTINUITY_MAX_BYTES * 2 || receipt.manifestBytes > CONTINUITY_MAX_BYTES) throw volumeLimit();
}

async function originals(ctx: ContinuityContext, row: Version, files: ContinuityFiles): Promise<SkillFile[]> {
  // Bound legacy JSONB before transferring it. Match both the current skill
  // inventory and SKILL.md, not just the version row's list of filenames.
  const [record] = await ctx.tx.select({
    inventory: skills.fileInventory,
    markdownHash: sql<string>`encode(sha256(convert_to(${skills.markdown}, 'UTF8')), 'hex')`,
    packageFileMap: versions.packageFileMap,
    inline: sql<SkillFile[] | null>`case when octet_length(${versions.fileInventory}::text) <= ${CONTINUITY_MAX_BYTES * 2}
      then ${versions.fileInventory} end`,
  }).from(skills).innerJoin(versions, and(eq(versions.companyId, skills.companyId),
    eq(versions.companySkillId, skills.id), eq(versions.id, skills.currentVersionId)))
    .where(and(eq(skills.companyId, ctx.companyId), eq(skills.id, row.skillId), eq(versions.id, row.id)));
  if (!record || !Array.isArray(record.inventory) || !record.inventory.length) throw unavailable();
  if (record.inventory.length + 1 > files.remainingFiles || record.inline === null) throw volumeLimit();
  if (!Array.isArray(record.inline)) throw unavailable();
  if (record.inline.length + 1 > files.remainingFiles) throw volumeLimit();
  const expected = new Map<string, SkillFile["kind"]>();
  const folded = new Set<string>();
  // Do not let schema stripping hide a contradictory mode or encoding.
  for (const entry of companySkillFileInventoryEntrySchema.strict().array().parse(record.inventory)) {
    checkPath(entry);
    if (folded.has(entry.path.toLowerCase())) throw unavailable();
    expected.set(entry.path, entry.kind);
    folded.add(entry.path.toLowerCase());
  }
  if (expected.get("SKILL.md") !== "skill") throw unavailable();
  let contents: SkillFile[] = [];
  if (!row.packageId) {
    if (record.packageFileMap !== null) throw unavailable();
    contents = companySkillVersionFileInventoryEntrySchema.strict().array().parse(record.inline);
  } else {
    if (record.inline.length || !row.packageHash) throw unavailable();
    // prepare() deduplicates by company and content hash. It can mark a Git
    // package durable without removing its restore recipe. The flag proves
    // retention only, so keep excluding mixed provenance under the same lock.
    const [snapshot] = await ctx.tx.select({ storage: packages.storage }).from(packages)
      .where(and(eq(packages.companyId, ctx.companyId), eq(packages.id, row.packageId),
        eq(packages.contentHash, row.packageHash), isNull(packages.restore), isNull(packages.upload))).for("share");
    if (!snapshot?.storage) throw unavailable();
    const receipt = snapshot.storage;
    checkReceipt(ctx, receipt, files);
    if (expected.size !== receipt.fileCount || (record.packageFileMap !== null &&
      (!Array.isArray(record.packageFileMap) || record.packageFileMap.some(file =>
        file.path !== file.sourcePath || expected.get(file.path) !== file.kind || (file.encoding ?? "utf8") !== "utf8")))) {
      throw unavailable();
    }
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(Math.min(await remainingTime(ctx), 30_000))]);
    // Native verification reads both durable objects and checks tar entries,
    // sizes and hashes in private scratch space. It never uses a warm cache or
    // downloads a recovery recipe when a locked storage receipt is present.
    const store = skillPackageStore(ctx.tx as unknown as Db, ctx.storage);
    const verified = await store.verifyDurable(ctx.companyId, row.packageId, signal, async (root, manifest) => {
      if (manifest.contentHash !== row.packageHash || manifest.files.length !== receipt.fileCount
        || manifest.totalBytes !== receipt.totalBytes || !skillVersionUsesWholePackage(record, manifest)) return false;
      for (const file of manifest.files) {
        checkPath(file);
        if (expected.get(file.path) !== file.kind) return false;
        const bytes = await readFile(path.join(root, file.path), { signal });
        const content = bytes.toString("utf8");
        if (bytes.length !== file.size || sha256(bytes) !== file.sha256 || !Buffer.from(content).equals(bytes)) return false;
        contents.push({ path: file.path, kind: file.kind, content });
      }
      return true;
    });
    signal.throwIfAborted();
    if (!verified || skillSnapshotHash(contents) !== row.packageHash) throw unavailable();
  }
  const paths = new Set(expected.keys());
  let size = 0;
  for (const file of contents) {
    size += Buffer.byteLength(file.content);
    if (size > files.remainingBytes) throw volumeLimit();
    if (expected.get(file.path) !== file.kind || !expected.delete(file.path)) throw unavailable();
    checkPath(file);
    checkBody(file, paths);
    if (file.path === "SKILL.md" && (!file.content.trim() || sha256(file.content) !== record.markdownHash)) throw unavailable();
  }
  if (expected.size) throw unavailable();
  return contents.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

export async function skillSnapshot(ctx: ContinuityContext, selection: ContinuitySelection, files: ContinuityFiles) {
  if (!uuid.test(selection.id)) throw invisible();
  const [row] = await currentVersions(ctx, { id: selection.id });
  if (!row || row.id !== selection.id) throw invisible();
  await remainingTime(ctx);
  if (item(ctx, row).version !== selection.version) throw new HttpError(412, "技能版本已变化，请刷新后重新选择。");
  const contents = await originals(ctx, row, files).catch(async error => {
    // Let readContinuity map the original query failure. Another clock read
    // on an aborted transaction would replace it with 25P02. For unwrapped
    // SQLSTATEs exclude filesystem codes of the same shape (EPERM, E2BIG).
    const code = postgresErrorCode(error);
    if (error instanceof DrizzleQueryError || (code && /\d/.test(code) && !Object.hasOwn(os.constants.errno, code))) throw error;
    // A package timeout or storage failure can also outlive the grant.
    await remainingTime(ctx);
    if (error instanceof HttpError && error.status === 413) throw volumeLimit();
    if (error instanceof HttpError && error.status === 404) throw invisible();
    throw unavailable();
  });
  await remainingTime(ctx);
  // The original paths are documentation only. Never emit an installable
  // SKILL.md, an executable, or a ZIP path derived from a skill filename.
  const prefix = `skill/${row.id}/`;
  const entries = contents.map((file, index) => ({
    originalPath: file.path, kind: file.kind, path: prefix + (file.path === "SKILL.md" ? "skill.txt" : `file-${index + 1}.txt`),
  }));
  files.json(prefix + "version.json", {
    skillId: row.skillId, versionId: row.id, revisionNumber: row.revision, files: entries,
  });
  contents.forEach((file, index) => files.add(entries[index]!.path, file.content));
}
