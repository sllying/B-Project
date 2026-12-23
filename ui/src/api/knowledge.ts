import {
  knowledgeBoardSchema, knowledgeCommandSchema, knowledgeIdempotencyKeySchema, knowledgePreviewInputSchema,
  knowledgePreviewSchema, knowledgeReceiptSchema, type KnowledgeBoard, type KnowledgeCommand, type KnowledgeLine,
  type KnowledgePreviewInput, type KnowledgeSource, type QuoteLine,
} from "@paperclipai/shared";
import { ApiError, requestResponse } from "./client";
import type { BoardScope } from "./coordination";

export type KnowledgeTarget = BoardScope & Pick<KnowledgeBoard, "quoteId" | "issueId" | "quoteVersion"> & {
  owner: boolean;
  lines: ReadonlyMap<string, Pick<QuoteLine, "lineNo" | "version" | "quantity" | "sku" | "unit">>;
};
export type KnowledgeAttempt = {
  viewerRevision: string;
  input: KnowledgeCommand;
  key: string;
};

export function sameSource(left: KnowledgeSource | undefined, right: KnowledgeSource) {
  return left?.quoteId === right.quoteId && left.lineId === right.lineId && left.lineVersion === right.lineVersion
    && left.evidenceVersionDigest === right.evidenceVersionDigest && left.evidenceDigest === right.evidenceDigest;
}

export function currentAccess(value: { accessExpiresAt: string | null }) {
  return value.accessExpiresAt === null || Date.parse(value.accessExpiresAt) > Date.now();
}

function changed(): never {
  throw new ApiError("核对权限或来源已变化", 412, null);
}

type Post = { path: "preview"; input: KnowledgePreviewInput; viewerRevision: string }
  | (KnowledgeAttempt & { path: "commands" | "receipt" });

// The shared GET coalescer keys by URL alone. Keep the P2 viewer header on
// every request and never retain server messages or input in an error.
async function request(target: KnowledgeTarget, signal: AbortSignal, post?: Post) {
  const headers: Record<string, string> = { "X-Coordination-User-Id": target.userId };
  const init: RequestInit = { signal, headers, cache: "no-store", mode: "same-origin", redirect: "error" };
  const base = "/companies/" + encodeURIComponent(target.companyId) + "/knowledge/";
  if (post) {
    if (post.input.quoteId !== target.quoteId) changed();
    headers["X-Coordination-Revision"] = post.viewerRevision;
    if (post.path !== "preview") headers["Idempotency-Key"] = knowledgeIdempotencyKeySchema.parse(post.key);
    init.method = "POST";
    init.body = JSON.stringify(post.path === "preview"
      ? knowledgePreviewInputSchema.parse(post.input) : knowledgeCommandSchema.parse(post.input));
  }
  try {
    const response = await requestResponse(base + (post?.path ?? "quotes/" + encodeURIComponent(target.quoteId)), init);
    return await response.json() as unknown;
  } catch (error) {
    if (error instanceof ApiError) {
      // ApiError defaults to body.error (human copy). The knowledge route
      // puts its one actionable, non-sensitive code next to that copy.
      const { body } = error;
      const raw = body && typeof body === "object" && "code" in body ? body.code : error.code;
      const code = error.status === 409 && raw === "knowledge_rule_limit" ? raw : null;
      throw new ApiError("核对请求未完成", error.status, null, { code });
    }
    throw new Error("无法核实响应");
  }
}

export const knowledgeApi = {
  async board(target: KnowledgeTarget, signal: AbortSignal) {
    const { data } = knowledgeBoardSchema.safeParse(await request(target, signal));
    if (!data) throw new Error("工作台响应无效");
    if (data.companyId !== target.companyId || data.quoteId !== target.quoteId || data.issueId !== target.issueId
      || data.canManage !== target.owner || !currentAccess(data)) changed();
    // A grant edit can advance the quote before its live event arrives.
    // Reject the stale join without treating it as a revoked membership.
    if (data.quoteVersion !== target.quoteVersion) throw new ApiError("询价版本已变化", 409, null);
    const seen = new Set<string>();
    for (const row of data.lines) {
      const signed = target.lines.get(row.lineId);
      if (row.quoteId !== target.quoteId || seen.has(row.lineId) || !signed || signed.version !== row.lineVersion
        || signed.lineNo !== row.lineNo || signed.quantity !== row.quantity) changed();
      seen.add(row.lineId);
    }
    if (!data.canManage && (data.decisions.length || data.candidates.some(item =>
      !item.mine || item.canReview || item.source.quoteId !== target.quoteId)
      || data.versions.some(item => item.canRevoke || item.source.quoteId !== target.quoteId))) changed();
    return data;
  },

  async preview(target: KnowledgeTarget, board: KnowledgeBoard, line: KnowledgeLine,
    input: KnowledgePreviewInput, signal: AbortSignal) {
    if (!target.owner || !board.canManage || !currentAccess(board) || line.quoteId !== input.quoteId
      || line.lineId !== input.lineId || line.lineVersion !== input.lineVersion) changed();
    const { data } = knowledgePreviewSchema.safeParse(await request(target, signal, {
      path: "preview", viewerRevision: board.viewerRevision, input,
    }));
    if (!data) throw new Error("预览响应无效");
    if (data.companyId !== target.companyId || data.viewerRevision !== board.viewerRevision || !currentAccess(data)
      || !sameSource(line, data.source) || data.mode !== input.mode) changed();
    const effective = input.mode === "current" ? data.previewedAt : input.effectiveAt;
    const known = input.mode === "current" ? data.previewedAt : input.knownAt;
    if (Date.parse(data.effectiveAt) !== Date.parse(effective) || Date.parse(data.knownAt) !== Date.parse(known)) changed();
    return data;
  },

  async submit(target: KnowledgeTarget, attempt: KnowledgeAttempt, path: "commands" | "receipt", signal: AbortSignal) {
    const { data } = knowledgeReceiptSchema.safeParse(await request(target, signal, { ...attempt, path }));
    const { input } = attempt;
    const version = "expectedVersion" in input ? input.expectedVersion + 1 : 1;
    if (!data || data.version !== version || (path === "receipt" && !data.replayed)
      || ("candidateId" in input && input.candidateId !== data.targetId)
      || ("versionId" in input && input.versionId !== data.targetId)) throw new Error("回执无法确认");
    return data;
  },
};
