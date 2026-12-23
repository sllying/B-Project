import {
  assistantHandoffBoardSchema, assistantHandoffCommandSchema, assistantHandoffIdempotencyKeySchema,
  assistantHandoffWriteResultSchema, type AssistantHandoffBoard, type AssistantHandoffCommand,
} from "@paperclipai/shared";
import { canonicalDigest } from "@/components/assistant-handoffs/files";
import { sameSelection } from "@/components/assistant-handoffs/policy";
import { ApiError, requestResponse } from "./client";

export type HandoffViewer = Pick<AssistantHandoffBoard, "companyId" | "userId" | "viewerRevision">;
export interface HandoffRequest extends HandoffViewer {
  key: string;
  input: AssistantHandoffCommand;
}

function checkViewer(scope: HandoffViewer, board: AssistantHandoffBoard) {
  if (board.companyId !== scope.companyId || board.userId !== scope.userId) throw new ApiError("登录身份已变化", 401, null);
  if (board.viewerRevision !== scope.viewerRevision) throw new ApiError("授权已变化", 412, null);
  if (board.accessExpiresAt && Date.parse(board.accessExpiresAt) <= Date.now()) throw new Error("状态已过期");
  return board;
}

async function request(scope: HandoffViewer, signal: AbortSignal, post?: {
  path: "commands" | "receipt";
  attempt: HandoffRequest;
}) {
  const headers: Record<string, string> = {
    "X-Coordination-User-Id": scope.userId,
    "X-Coordination-Revision": scope.viewerRevision,
  };
  const init: RequestInit = { headers, signal, cache: "no-store", mode: "same-origin", redirect: "error" };
  let path = "/companies/" + encodeURIComponent(scope.companyId) + "/assistant-handoffs";
  if (post) {
    const key = assistantHandoffIdempotencyKeySchema.safeParse(post.attempt.key);
    const command = assistantHandoffCommandSchema.safeParse(post.attempt.input);
    if (!key.success || !command.success) throw new Error("交接参数不完整");
    headers["Idempotency-Key"] = key.data;
    init.method = "POST";
    init.body = JSON.stringify(command.data);
    path += "/" + post.path;
  }
  // The coalescing GET does not forward per-viewer headers. Do not retain
  // server messages, reflected input or JSON parser details in read state.
  try {
    const response = await requestResponse(path, init);
    return await response.json() as unknown;
  } catch (error) {
    if (error instanceof ApiError) throw new ApiError("交接请求未完成", error.status, null);
    throw new Error("交接响应不可用");
  }
}

async function submit(attempt: HandoffRequest, path: "commands" | "receipt", signal: AbortSignal) {
  const result = assistantHandoffWriteResultSchema.safeParse(await request(attempt, signal, { path, attempt }));
  if (!result.success) throw new Error("无法核实交接回执");
  const { board, package: pack, receipt } = result.data;
  checkViewer(attempt, board);
  const { input } = attempt;
  if (path === "receipt" && !receipt.replayed) throw new Error("无法核实原回执");
  if (pack) {
    const { packageDigest, ...contents } = pack;
    const row = board.handoffs.find(item => item.delegationId === pack.delegationId);
    if (input.action !== "issue" || !row?.mine || row.status !== "pending" || row.issueId !== input.issueId
      || row.cardVersion !== input.expectedVersion || !sameSelection(input.selection, pack)
      || await canonicalDigest(contents) !== packageDigest) throw new Error("任务包与签发范围不符");
    checkViewer(attempt, board);
  }
  return result.data;
}

export const assistantHandoffsApi = {
  async board(viewer: HandoffViewer, signal: AbortSignal) {
    const result = assistantHandoffBoardSchema.safeParse(await request(viewer, signal));
    if (!result.success) throw new Error("无法核对交接状态");
    return checkViewer(viewer, result.data);
  },
  command: (attempt: HandoffRequest, signal: AbortSignal) => submit(attempt, "commands", signal),
  receipt: (attempt: HandoffRequest, signal: AbortSignal) => submit(attempt, "receipt", signal),
};
