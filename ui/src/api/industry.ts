import {
  industryBoardSchema, industryDetailSchema, industryResultSchema,
  type IndustryBatch, type IndustryBatchAssignment, type IndustryBoard, type IndustryCommand,
  type IndustryDetail, type IndustryRole,
} from "@paperclipai/shared";
import { ApiError, requestResponse } from "./client";
import type { BoardScope } from "./coordination";
import { readApiJson } from "./response";
import { createUuid } from "@/lib/uuid";

type Viewer = BoardScope & Pick<IndustryBoard, "viewerRevision">;
export type IndustryTarget = Pick<IndustryDetail, "quoteId" | "issueId" | "viewerRevision">;

// The general GET coalescer keys only on the path and drops caller headers.
async function request(scope: BoardScope | Viewer, suffix: string, signal: AbortSignal,
  write?: { command: IndustryCommand; key: string }) {
  const headers: Record<string, string> = { "X-Coordination-User-Id": scope.userId };
  if ("viewerRevision" in scope) headers["X-Coordination-Revision"] = scope.viewerRevision;
  if (write) headers["Idempotency-Key"] = write.key;
  const url = `/companies/${encodeURIComponent(scope.companyId)}/industry${suffix}`;
  const response = await requestResponse(url, {
    headers, signal, cache: "no-store",
    ...(write && { method: "POST", body: JSON.stringify(write.command) }),
  });
  return readApiJson(response);
}

export function industryExpired(data: Pick<IndustryBoard, "accessExpiresAt">) {
  return data.accessExpiresAt !== null && !(Date.parse(data.accessExpiresAt) > Date.now());
}

// A change of duties is not a change of viewer. Each form separately checks
// its current grant, so another role changing cannot reset an unrelated draft.
export function industryWorkspaceKey(viewer: Viewer, quoteId: string, batchId: string | null) {
  return JSON.stringify([viewer.companyId, viewer.userId, viewer.viewerRevision, quoteId, batchId]);
}

export function industryAssignmentActive(item: IndustryBatchAssignment, now = Date.now()) {
  return !item.inactive && Date.parse(item.expiresAt) > now;
}

export function industryAssigned(batch: IndustryBatch, userId: string, role: IndustryRole) {
  return batch.roles.includes(role) && batch.assignments.some(item =>
    item.role === role && item.userId === userId && industryAssignmentActive(item));
}

// Other holders' deadlines refresh the owner's roster, never the owner's session.
export function nextIndustryAssignmentExpiry(detail: IndustryDetail | null | undefined, userId: string, now = Date.now()) {
  let next = Infinity;
  for (const batch of detail?.batches ?? []) {
    for (const item of batch.assignments) {
      if (item.userId !== userId && industryAssignmentActive(item, now)) next = Math.min(next, Date.parse(item.expiresAt));
    }
  }
  return next;
}

// Keep identical, versioned writes on the same key even after a form is
// reopened. A per-tab nonce keeps the key opaque.
let nonce: string | undefined;
export async function industryRequestKey(viewer: Viewer, command: IndustryCommand) {
  if (!globalThis.crypto?.subtle || command.action === "preflight" || command.action === "preflightRetry") {
    return createUuid();
  }
  nonce ??= createUuid();
  const text = JSON.stringify([nonce, viewer.companyId, viewer.userId, viewer.viewerRevision, command]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

// As in P2 BoardAttempts, only an opaque duplicate guard survives pruning or
// unmount. An unresolved POST must not be repeated by resubmitting a form.
const unsettled = new WeakMap<object, Map<string, string>>();

function localSignature(viewer: Viewer, command: IndustryCommand) {
  // Plain HTTP previews lack SubtleCrypto. Compare locally, send only a UUID.
  const text = JSON.stringify([viewer.companyId, viewer.userId, viewer.viewerRevision, command]);
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    a = Math.imul(a ^ text.charCodeAt(i), 2654435761);
    b = Math.imul(b ^ text.charCodeAt(i), 1597334677);
  }
  return [text.length, a, b].join("/");
}

export function guardIndustryWrite(app: object, viewer: Viewer, command: IndustryCommand, proposed: string) {
  const keys = unsettled.get(app) ?? new Map<string, string>();
  unsettled.set(app, keys);
  const signature = globalThis.crypto?.subtle ? proposed : localSignature(viewer, command);
  const previous = keys.get(signature);
  const key = previous ?? proposed;
  keys.set(signature, key);
  return {
    key, repeated: !!previous,
    settle() {
      if (keys.get(signature) === key) keys.delete(signature);
    },
  };
}

export function industryCanAct(detail: IndustryDetail, userId: string, batchId: string | null,
  action: IndustryCommand["action"]) {
  if (industryExpired(detail)) return false;
  if (action === "confirm" || action === "preflight") return !batchId && detail.canManage;
  const batch = detail.batches.find(b => b.id === batchId);
  if (!batch) return false;
  switch (action) {
    case "assign":
    case "preflightRetry":
    case "retry": return detail.canManage;
    case "receive":
    case "inspect": return industryAssigned(batch, userId, action);
    case "submitReport":
    case "reconcile": return industryAssigned(batch, userId, "follow");
    case "reviewReport": return industryAssigned(batch, userId, "review");
  }
}

export function canRunIndustry(detail: IndustryDetail, userId: string, batchId: string | null,
  command: IndustryCommand, replay = false) {
  if (command.quoteId !== detail.quoteId || !industryCanAct(detail, userId, batchId, command.action)) return false;
  if ("quoteVersion" in command) return replay || command.quoteVersion === detail.quoteVersion;
  return command.batchId === batchId && (replay ||
    detail.batches.find(b => b.id === batchId)?.version === command.expectedVersion);
}

// Replaying a known key can recover a receipt after the version has advanced.
// It must never bypass a missing grant or use a failed refresh as authorization.
export function industryRequestState(viewer: Viewer, batchId: string | null, command: IndustryCommand,
  data: { board: IndustryBoard; detail: IndustryDetail | null } | null | undefined, ready: boolean, replay: boolean) {
  if (!data?.detail || data.board.companyId !== viewer.companyId || data.detail.companyId !== viewer.companyId ||
      data.board.viewerRevision !== viewer.viewerRevision || data.detail.viewerRevision !== viewer.viewerRevision ||
      industryExpired(data.board) || !canRunIndustry(data.detail, viewer.userId, batchId, command, true)) return "denied";
  if (!ready) return "checking";
  if (!replay && !canRunIndustry(data.detail, viewer.userId, batchId, command)) return "stale";
  return "ready";
}

function verify<T extends IndustryBoard | IndustryDetail>(scope: BoardScope, data: T): T {
  if (data.companyId !== scope.companyId) {
    throw new ApiError("登录身份已变化", 401, null);
  }
  if (industryExpired(data)) throw new ApiError("授权已到期", 404, null);
  return data;
}

export const industryApi = {
  async board(scope: BoardScope, signal: AbortSignal) {
    const result = industryBoardSchema.safeParse(await request(scope, "", signal));
    if (!result.success) throw new Error("无法核对跟办摘要");
    return verify(scope, result.data);
  },

  async detail(scope: BoardScope, target: IndustryTarget, signal: AbortSignal) {
    const { quoteId, issueId, viewerRevision } = target;
    const result = industryDetailSchema.safeParse(await request(
      { ...scope, viewerRevision }, `/quotes/${encodeURIComponent(quoteId)}`, signal,
    ));
    if (!result.success || result.data.quoteId !== quoteId || result.data.issueId !== issueId ||
        result.data.batches.some(batch => batch.quoteId !== quoteId || batch.issueId !== issueId)) {
      throw new Error("跟办单据与任务不匹配");
    }
    if (result.data.viewerRevision !== viewerRevision) throw new ApiError("成员权限已变化", 412, null);
    const { canManage, candidates, lines, batches } = result.data;
    if (!canManage && (candidates.length || lines.length || !batches.length || batches.some(batch =>
      !batch.roles.length || batch.assignments.some(item => item.userId !== scope.userId || !batch.roles.includes(item.role)) ||
      batch.roles.some(role => !batch.assignments.some(item => item.role === role && !item.inactive)) ||
      (batch.lines.length && batch.roles.every(role => role === "review")) ||
      (batch.report && !batch.roles.some(role => role === "follow" || role === "review"))
    ))) throw new ApiError("跟办可见范围已变化", 404, null);
    return verify(scope, result.data);
  },

  // Authorize every selection afresh. A session change must not reopen an
  // earlier viewer's quote, even when signing back in as the same user.
  async load(scope: BoardScope, target: IndustryTarget | null, signal: AbortSignal) {
    const board = await industryApi.board(scope, signal);
    if (!target || target.viewerRevision !== board.viewerRevision ||
        (!board.canManage && !board.batches.some(b => b.quoteId === target.quoteId && b.issueId === target.issueId && b.roles.length))) {
      return { board, detail: null };
    }
    const detail = await industryApi.detail(scope, target, signal);
    if (industryExpired(board) || board.canManage !== detail.canManage) throw new ApiError("权限已变化", 412, null);
    return { board, detail };
  },

  async command(viewer: Viewer, command: IndustryCommand, key: string, signal: AbortSignal) {
    const result = industryResultSchema.safeParse(await request(viewer, "/commands", signal, { command, key }));
    if (!result.success || result.data.action !== command.action ||
        ("receipt" in result.data && "batchId" in command && result.data.receipt.batchId !== command.batchId)) {
      throw new Error("无法核对跟办回执");
    }
    if ("preflight" in result.data) {
      const expected = new Set(command.action === "preflight" ? command.lines.map(line => line.lineId)
        : command.action === "preflightRetry" ? [command.line.lineId] : []);
      if (result.data.preflight.lines.some(line => !expected.delete(line.lineId)) || expected.size) {
        throw new Error("预检明细与选择范围不符");
      }
    }
    return result.data;
  },
};
