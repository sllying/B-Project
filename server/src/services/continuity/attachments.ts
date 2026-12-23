import { addAbortSignal } from "node:stream";
import { sql } from "drizzle-orm";
import {
  activityLog, assets, caseAttachments, companyLogos, issueAttachments as links,
  issueWorkProducts, issues, projects, runnerApiResponseReservations, type Db,
} from "@paperclipai/db";
import { CONTINUITY_MAX_BYTES, CONTINUITY_MAX_FILES, isUuidLike } from "@paperclipai/shared";
import { MAX_ATTACHMENT_BYTES } from "../../attachment-types.js";
import { redactSensitiveText } from "../../redaction.js";
import { isManualOnly } from "../agent-invokability.js";
import { canActorReadAssetContent } from "../asset-content-access.js";
import { authorizationService } from "../authorization.js";
import { withFreshAuthorizationReads } from "../authorization-read-scope.js";
import type { ProjectionContext } from "../coordination/access.js";
import { changedViewer, invisible } from "../coordination/context.js";
import type { ContinuityContext } from "./context.js";
import { containsCredential, containsRestrictedText, sha256, volumeLimit, type ContinuityFiles } from "./files.js";

type Source = {
  attachmentId: string; issueId: string; companyId: string; id: string;
  createdByUserId: string; createdByAgentId: null;
  objectKey: string; provider: string; byteSize: string; sha256: string; contentType: string;
  linkVersion: string; assetVersion: string;
};

function actor(ctx: ProjectionContext) {
  return { type: "board", source: "session", userId: ctx.userId, ignoreInstanceAdmin: true } as const;
}

// Only the key minted by StorageService for a direct Issue upload. In
// particular, the generic image API accepts a user-chosen namespace. Neither
// that namespace, a draft, nor a link in free text proves ownership.
function directUpload(row: Source, companyId: string, issueId: string) {
  const prefix = `${companyId}/issues/${issueId}/`;
  return row.companyId === companyId && row.issueId === issueId && row.createdByAgentId === null
    && !!row.createdByUserId && row.createdByUserId !== "local-board"
    && isUuidLike(row.id) && isUuidLike(row.attachmentId)
    && row.objectKey.startsWith(prefix) && !row.objectKey.includes("..") && !row.objectKey.endsWith(".")
    && /^\d{4}\/(?:0[1-9]|1[0-2])\/(?:0[1-9]|[12]\d|3[01])\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}-[A-Za-z0-9._-]{1,136}$/.test(row.objectKey.slice(prefix.length));
}

// Called after the issue projector has established P1 export and the P2 and
// industry scopes. The board session must also own the current generation.
// Only published human task files qualify. Comments can be private, deleted,
// unsubmitted or channel imports. No comment/body, filename or run is read.
async function sources(ctx: ProjectionContext, issueId: string, lock: boolean) {
  const { tx, companyId, userId, generation, member } = ctx;
  if (!isManualOnly() || ctx.role !== "owner" || member.role !== "owner" || member.userId !== userId
    || !userId || userId === "local-board" || generation !== member.generation || !ctx.accessExpiresAt) throw invisible();
  const decision = await withFreshAuthorizationReads(() => authorizationService(tx).decide({
    actor: actor(ctx), action: "issue:read", resource: { type: "issue", companyId, issueId },
  }, { suppressIssuePrivacyWarning: true }));
  if (!decision.allowed) throw invisible();
  ctx.trackVisibleIssue(issueId);

  // The asset FK is global. Even an inconsistent cross-tenant secondary link
  // disqualifies the asset; never project or traverse the other tenant's row.
  // FOR UPDATE on the asset also conflicts with FK KEY SHARE when a case or
  // runner attempts to claim it during delivery. No row is modified.
  const rows = await tx.execute<Source>(sql`
    select l.id as "attachmentId", l.issue_id as "issueId", a.company_id as "companyId", a.id,
      a.created_by_user_id as "createdByUserId", a.created_by_agent_id as "createdByAgentId",
      a.object_key as "objectKey", a.provider, a.byte_size::text as "byteSize", a.sha256,
      a.content_type as "contentType", l.xmin::text as "linkVersion", a.xmin::text as "assetVersion"
    from ${links} l
    join ${issues} i on i.company_id = l.company_id and i.id = l.issue_id
    join ${assets} a on a.company_id = l.company_id and a.id = l.asset_id
    where l.company_id = ${companyId}::uuid and l.issue_id = ${issueId}::uuid
      and current_user = 'bproject_app' and current_setting('bproject.user_id', true) = ${userId}
      and coordination.generation(${companyId}::uuid, array['owner']) = ${generation}::uuid
      and clock_timestamp() < ${ctx.accessExpiresAt}::timestamptz
      and i.scope = 'board' and i.visibility = 'open' and i.hidden_at is null and i.harness_kind is null
      and i.privacy_root_issue_id is null and i.privacy_parent_issue_id is null and i.channel_id is null
      and i.conversation_agent_id is null and i.conversation_user_id is null and i.source_trust is null
      and i.origin_kind = 'manual' and i.origin_run_id is null
      and (i.project_id is null or exists (
        select 1 from ${projects} p where p.company_id = i.company_id and p.id = i.project_id
          and p.visibility = 'open' and p.personal_owner_user_id is null for share))
      and l.issue_level is true and l.issue_comment_id is null and l.originating_run_id is null
      and a.created_by_agent_id is null and a.created_by_user_id not in ('', 'local-board')
      and octet_length(a.created_by_user_id) <= 255
      and octet_length(a.object_key) <= 300 and octet_length(a.content_type) <= 128
      and octet_length(a.provider) <= 32 and octet_length(a.sha256) <= 64
      and a.object_key like i.company_id::text || '/issues/' || i.id::text || '/%'
      and exists (select 1 from ${activityLog} r
        where r.company_id = i.company_id and r.entity_type = 'issue' and r.entity_id = i.id::text
          and r.action = 'issue.attachment_added' and r.actor_type = 'user' and r.actor_id = a.created_by_user_id
          and r.agent_id is null and r.run_id is null and r.details->>'attachmentId' = l.id::text for share)
      and not exists (select 1 from ${links} other where other.asset_id = a.id and other.id <> l.id)
      and not exists (select 1 from ${caseAttachments} c where c.asset_id = a.id)
      and not exists (select 1 from ${runnerApiResponseReservations} r where r.asset_id = a.id)
      and not exists (select 1 from ${companyLogos} logo where logo.asset_id = a.id)
      and not exists (select 1 from ${issueWorkProducts} w where w.company_id = i.company_id
        and ((w.provider = 'paperclip' and w.external_id = l.id::text)
          or (w.issue_id = i.id and w.metadata->>'attachmentId' = l.id::text)))
    order by l.id limit ${CONTINUITY_MAX_FILES + 1}
    ${lock ? sql`for share of i, l for update of a` : sql``}
  `);
  if (rows.length > CONTINUITY_MAX_FILES) return null;
  return rows.filter(row => directUpload(row, companyId, issueId));
}

// No storage I/O in catalog. SQL admits only the one native issue source and
// excludes every other asset association before applying the scan limit.
export async function issueAttachmentVersion(ctx: ProjectionContext, issueId: string): Promise<string> {
  return sha256(JSON.stringify(await sources(ctx, issueId, false)));
}

const reasons = {
  limit: "超出处理上限，未取得原件。请减少选择并分卷，单项过大请联系企业负责人。",
  offline: "原件来源不可用，未取得原件。",
  integrity: "原件长度或摘要无法核对，未取得原件。",
  format: "无法安全核验此格式，未取得原件。",
  incomplete: "附件原件未全部收录，请由有权人员对照原工单核对。",
};

const formulaPrefix = /(?:^|[,;\t\r\n]) *(?:["'] *)?[=+@-]/;
const markdownListOrNumber = /^(?:[-+] +[\p{L}\p{N}][\p{L}\p{N} 、]*[。.!?]?|-\d+(?:\.\d+)?)$/u;

function hasFormula(text: string, row: Source) {
  if (!formulaPrefix.test(text)) return false;
  // Both the MIME type and the filename come from the uploader. Even when
  // they agree, keep strict checks for delimited data and any expressions.
  if (row.contentType !== "text/markdown" || !/\.(?:md|markdown)$/.test(row.objectKey)
    || /[,;\t|]/.test(text)) return true;
  for (const [line] of text.matchAll(/[^\r\n]+/g)) {
    if (formulaPrefix.test(line) && !markdownListOrNumber.test(line.trim())) return true;
  }
  return false;
}

// A human upload does not certify the contents of an archive, scan, workbook
// or active document. Only transfer inspectable plain text, byte-for-byte.
function transferable(bytes: Buffer, row: Source) {
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).normalize("NFKC"); }
  catch { return false; }
  if (containsRestrictedText(text)
    || /(?:\/\/|\\|(?:https?|ftp|file|data|javascript|mailto|ssh):|www\.|<[/!a-z])/i.test(text)
    || hasFormula(text, row)
    || /(?:secret|passw(?:or)?d|api[ _-]?key|credential|bearer|token|private|authorization|cookie|system[ _-]?prompt)/i.test(text)
    || /(?:confidential|restricted|supplier|rebate|cost|floor[ _-]?price|purchase[ _-]?price)/i.test(text)
    || containsCredential(text) || redactSensitiveText(text) !== text) return false;
  return true;
}

// Charge attempted bytes and opens too. Each continuity pass has a distinct
// P2 transaction. No data, permissions or handles are retained in the budget.
const budgets = new WeakMap<ProjectionContext["tx"], { bytes: number; files: number }>();

async function readOriginal(ctx: ContinuityContext, row: Source, size: number, signal: AbortSignal) {
  const { storage, companyId } = ctx;
  let cancel!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
  });
  try {
    // A provider can finish opening after the caller was cancelled.
    const opening = storage.getObject(companyId, row.objectKey, { signal }).then(result => {
      if (signal.aborted) result.stream.on("error", () => {}).destroy();
      return result;
    });
    const { stream, contentLength } = await Promise.race([opening, cancelled]);
    try {
      if (contentLength !== undefined && contentLength !== size) {
        stream.on("error", () => {});
        return reasons.integrity;
      }
      const bytes = Buffer.alloc(size);
      let offset = 0;
      for await (const chunk of addAbortSignal(signal, stream)) {
        if (!(chunk instanceof Uint8Array) || chunk.length > size - offset) return reasons.integrity;
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      if (offset !== size || sha256(bytes) !== row.sha256) return reasons.integrity;
      return bytes;
    } finally { stream.destroy(); }
  } catch {
    ctx.signal.throwIfAborted();
    return reasons.offline;
  } finally { signal.removeEventListener("abort", cancel); }
}

async function remainingTime(ctx: ContinuityContext) {
  ctx.signal.throwIfAborted();
  const ms = Date.parse(ctx.accessExpiresAt ?? "") - (await ctx.now()).getTime();
  if (!Number.isFinite(ms) || ms <= 0) throw invisible();
  ctx.signal.throwIfAborted();
  return ms;
}

export async function issueAttachments(ctx: ContinuityContext, issueId: string, files: ContinuityFiles): Promise<void> {
  ctx.signal.throwIfAborted();
  if (!ctx.sessionId) throw invisible();
  const rows = await sources(ctx, issueId, true);
  // Under READ COMMITTED, a second source could have committed while the
  // SELECT was waiting for its FK lock. Use a fresh statement before opening
  // storage, and repeat after I/O for associations without a foreign key.
  async function checkSources() {
    ctx.signal.throwIfAborted();
    if (rows?.length && JSON.stringify(rows) !== JSON.stringify(await sources(ctx, issueId, false))) throw changedViewer();
  }
  await checkSources();
  const root = `issue/${issueId}/`;
  const items: ({ id: string; path: string } | { id: string; reason: string })[] = [];
  const index = {
    scope: "仅核验公开手工工单中真人直接上传的企业附件。原件限可核验的 UTF-8 纯文本、CSV、TSV 和 Markdown。私有、受限、共享来源及无法安全确认的内容不列出。",
    ...(rows === null ? { reason: reasons.limit } : {}), items,
  };
  // Each slot covers a UUID with a path or reason. A withheld original
  // uses its slot only for the shared coverage notice.
  const reserve = Buffer.byteLength(JSON.stringify(index)) + 256 * (rows?.length ?? 0);
  if (files.remainingFiles < 1) throw volumeLimit();
  const budget = budgets.get(ctx.tx) ?? { bytes: CONTINUITY_MAX_BYTES, files: CONTINUITY_MAX_FILES };
  budgets.set(ctx.tx, budget);
  for (const row of rows ?? []) {
    ctx.signal.throwIfAborted();
    const allowed = await withFreshAuthorizationReads(() =>
      canActorReadAssetContent(ctx.tx as unknown as Db, actor(ctx), row));
    if (!allowed) throw invisible();
    const id = row.attachmentId;
    const size = Number(row.byteSize);
    if (!Number.isSafeInteger(size) || size <= 0 || !/^[a-f0-9]{64}$/.test(row.sha256)) {
      items.push({ id, reason: reasons.integrity });
    } else if (size > MAX_ATTACHMENT_BYTES || size > files.remainingBytes - reserve
      || files.remainingFiles < 2 || size > budget.bytes || budget.files < 1) {
      items.push({ id, reason: reasons.limit });
    } else if (row.provider !== "local_disk" || row.provider !== ctx.storage.provider) {
      items.push({ id, reason: reasons.offline });
    } else if (!["text/plain", "text/csv", "text/tab-separated-values", "text/markdown"].includes(row.contentType)) {
      items.push({ id, reason: reasons.format });
    } else {
      const ms = await remainingTime(ctx);
      const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(Math.min(ms, 3000))]);
      budget.bytes -= size;
      budget.files--;
      const result = await readOriginal(ctx, row, size, signal);
      await remainingTime(ctx);
      if (typeof result === "string") items.push({ id, reason: result });
      else if (transferable(result, row)) {
        const path = `${root}attachment-${id}.bin`;
        files.add(path, { encoding: "base64", data: result.toString("base64") });
        items.push({ id, path });
      } else {
        index.reason = reasons.incomplete;
      }
    }
  }
  // The service repeats the projection and compares all file checksums in a
  // separate transaction before sending the assembled response.
  await checkSources();
  ctx.signal.throwIfAborted();
  files.json(`${root}attachments.json`, index);
}
