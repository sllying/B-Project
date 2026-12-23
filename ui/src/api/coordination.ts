import {
  coordinationBoardSchema,
  coordinationCardDetailSchema,
  coordinationNoteSchema,
  coordinationWriteResultSchema,
  type CoordinationBoard,
  type CoordinationCommand,
} from "@paperclipai/shared";
import { api, ApiError, requestResponse } from "./client";
import { readApiJson } from "./response";

export type BoardScope = Pick<CoordinationBoard, "companyId" | "userId">;
type Viewer = BoardScope & Pick<CoordinationBoard, "viewerRevision">;

function path({ companyId }: BoardScope) {
  return `/companies/${encodeURIComponent(companyId)}/coordination`;
}

function headers(scope: BoardScope | Viewer) {
  const values: Record<string, string> = { "X-Coordination-User-Id": scope.userId };
  if ("viewerRevision" in scope) values["X-Coordination-Revision"] = scope.viewerRevision;
  return values;
}

// The native coalesced GET helper does not forward per-viewer headers.
// Use its underlying response client, never joining another session's read.
async function read(scope: BoardScope | Viewer, suffix: string, signal: AbortSignal) {
  const response = await requestResponse(path(scope) + suffix, {
    signal, headers: headers(scope), cache: "no-store",
  });
  return readApiJson(response);
}

function checkScope(scope: BoardScope | Viewer, board: CoordinationBoard) {
  if (board.companyId !== scope.companyId || board.userId !== scope.userId) {
    throw new ApiError("登录身份已变更", 401, null);
  }
  if ("viewerRevision" in scope && board.viewerRevision !== scope.viewerRevision) {
    throw new ApiError("成员权限已变更", 412, null);
  }
}

export const coordinationApi = {
  async board(scope: BoardScope, signal: AbortSignal) {
    const result = coordinationBoardSchema.safeParse(await read(scope, "", signal));
    if (!result.success) throw new Error("无法核对工作台数据");
    checkScope(scope, result.data);
    return result.data;
  },

  async card(viewer: Viewer, issueId: string, signal: AbortSignal) {
    const result = coordinationCardDetailSchema.safeParse(
      await read(viewer, `/cards/${encodeURIComponent(issueId)}`, signal),
    );
    if (!result.success || result.data.issueId !== issueId) throw new Error("无法核对任务详情");
    return result.data;
  },

  async notes(viewer: Viewer, signal: AbortSignal) {
    const result = coordinationNoteSchema.array().safeParse(await read(viewer, "/notes", signal));
    if (!result.success) throw new Error("无法核对个人记录");
    return result.data;
  },

  async command(viewer: Viewer, body: CoordinationCommand, key: string, signal: AbortSignal) {
    const result = coordinationWriteResultSchema.safeParse(
      await api.post(`${path(viewer)}/commands`, body, {
        signal, headers: { ...headers(viewer), "Idempotency-Key": key },
      }),
    );
    if (!result.success) throw new Error("无法核对操作回执");
    checkScope(viewer, result.data.board);
    return result.data;
  },
};
