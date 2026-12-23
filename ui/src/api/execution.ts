import {
  executionBoardSchema,
  executionCardSchema,
  executionReceiptSchema,
  executionWriteResultSchema,
  type ExecutionBoard,
  type ExecutionCommand,
} from "@paperclipai/shared";
import { api, ApiError, requestResponse } from "./client";
import { readApiJson } from "./response";

type Account = Pick<ExecutionBoard, "companyId" | "userId">;
type Viewer = Account & Pick<ExecutionBoard, "viewerRevision">;
export interface ExecutionRequest extends Viewer {
  key: string;
  input: ExecutionCommand;
}

function root({ companyId }: Account) {
  return `/companies/${encodeURIComponent(companyId)}/execution`;
}

// Coalesced GETs share by path alone and drop per-viewer headers.
async function read(scope: Account, suffix: string, signal: AbortSignal) {
  const response = await requestResponse(root(scope) + suffix, {
    headers: { "X-Coordination-User-Id": scope.userId }, cache: "no-store", signal,
  });
  return readApiJson(response);
}

function checkViewer(scope: Account, result: Viewer & Pick<ExecutionBoard, "accessExpiresAt">) {
  if (result.companyId !== scope.companyId || result.userId !== scope.userId) {
    throw new ApiError("登录身份已变化", 401, null);
  }
  if ("viewerRevision" in scope && result.viewerRevision !== scope.viewerRevision) {
    throw new ApiError("成员权限已变化", 412, null);
  }
  if (result.accessExpiresAt && Date.parse(result.accessExpiresAt) <= Date.now()) {
    throw new ApiError("访问已到期", 403, null);
  }
}

function post(request: ExecutionRequest, path: "commands" | "receipt", signal: AbortSignal) {
  return api.post(`${root(request)}/${path}`, request.input, {
    signal,
    headers: {
      "X-Coordination-User-Id": request.userId,
      "X-Coordination-Revision": request.viewerRevision,
      "Idempotency-Key": request.key,
    },
  });
}

export const executionApi = {
  async board(scope: Account, signal: AbortSignal) {
    const result = executionBoardSchema.safeParse(await read(scope, "", signal));
    if (!result.success) throw new Error("无法核对费用和名额");
    checkViewer(scope, result.data);
    return result.data;
  },

  async card(scope: Viewer, issueId: string, signal: AbortSignal) {
    const result = executionCardSchema.safeParse(
      await read(scope, `/cards/${encodeURIComponent(issueId)}`, signal),
    );
    if (!result.success || result.data.issueId !== issueId) throw new Error("无法核对建议记录");
    checkViewer(scope, result.data);
    return result.data;
  },

  async command(request: ExecutionRequest, signal: AbortSignal) {
    const result = executionWriteResultSchema.safeParse(await post(request, "commands", signal));
    if (!result.success) throw new Error("无法核对操作回执");
    checkViewer(request, result.data.board);
    return result.data.receipt;
  },

  // Read only. Even a missing receipt is not evidence that a call never ran.
  async receipt(request: ExecutionRequest, signal: AbortSignal) {
    const result = executionReceiptSchema.safeParse(await post(request, "receipt", signal));
    if (!result.success) throw new Error("无法核对操作回执");
    return result.data;
  },
};
