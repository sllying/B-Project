import {
  deviceBoardSchema, deviceCommandSchema, deviceIdempotencyKeySchema, deviceWriteResultSchema,
  type DeviceBoard, type DeviceCommand,
} from "@paperclipai/shared";
import { readDeviceJson, reviewPairing } from "@/components/devices/pairing";
import { ApiError, requestResponse } from "./client";

export type DeviceViewer = Pick<DeviceBoard, "companyId" | "userId" | "viewerRevision">;
export interface DeviceAttempt extends DeviceViewer {
  key: string;
  input: DeviceCommand;
}

function checkViewer(scope: DeviceViewer, board: DeviceBoard) {
  if (board.companyId !== scope.companyId || board.userId !== scope.userId) {
    throw new ApiError("登录身份已变化", 401, null);
  }
  if (board.viewerRevision !== scope.viewerRevision) throw new ApiError("授权已变化", 412, null);
  if (board.accessExpiresAt && Date.parse(board.accessExpiresAt) <= Date.now()) {
    throw new Error("状态已过期");
  }
  return board;
}

// Use the native non-coalescing client for both reads and writes. Neither a
// redirected request nor a shared GET may carry this account's private data.
async function request(
  scope: DeviceViewer, signal: AbortSignal, post?: { path: "commands" | "receipt"; attempt: DeviceAttempt },
) {
  const headers: Record<string, string> = {
    "X-Coordination-User-Id": scope.userId,
    "X-Coordination-Revision": scope.viewerRevision,
  };
  const init: RequestInit = { headers, cache: "no-store", mode: "same-origin", redirect: "error", signal };
  let path = `/companies/${encodeURIComponent(scope.companyId)}/devices`;
  if (post) {
    path += "/" + post.path;
    headers["Idempotency-Key"] = deviceIdempotencyKeySchema.parse(post.attempt.key);
    init.method = "POST";
    init.body = JSON.stringify(deviceCommandSchema.parse(post.attempt.input));
  }
  return readDeviceJson(await (await requestResponse(path, init)).text());
}

async function submit(attempt: DeviceAttempt, path: "commands" | "receipt", signal: AbortSignal) {
  const result = deviceWriteResultSchema.safeParse(await request(attempt, signal, { path, attempt }));
  if (!result.success) throw new Error("无法核实操作回执");
  const { board, receipt, pairing } = result.data;
  checkViewer(attempt, board);
  const { input } = attempt;
  if (!pairing) return { board, receipt, review: null };
  if (input.action !== "pair" || !board.bindings.some(b => b.id === pairing.bindingId
      && b.issueId === input.issueId && b.cardVersion === input.expectedVersion)) {
    throw new Error("配对回包与任务不符");
  }
  const review = await reviewPairing(input.registration, pairing, window.location.origin);
  return { board: checkViewer(attempt, board), receipt, review };
}

export const devicesApi = {
  async board(scope: DeviceViewer, signal: AbortSignal) {
    const result = deviceBoardSchema.safeParse(await request(scope, signal));
    if (!result.success) throw new Error("无法核实桌面设备权限");
    return checkViewer(scope, result.data);
  },
  command: (attempt: DeviceAttempt, signal: AbortSignal) => submit(attempt, "commands", signal),
  receipt: (attempt: DeviceAttempt, signal: AbortSignal) => submit(attempt, "receipt", signal),
};
