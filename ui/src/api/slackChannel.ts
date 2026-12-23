import {
  slackChannelBoardSchema,
  slackChannelResultSchema,
  type CoordinationBoard,
  type SlackChannelBoard,
  type SlackChannelCommand,
} from "@paperclipai/shared";
import { ApiError, requestResponse } from "./client";
import { readApiJson } from "./response";

type Viewer = Pick<CoordinationBoard, "companyId" | "userId" | "viewerRevision" | "roles">;
type Submission = { route: "commands" | "receipt"; command: SlackChannelCommand; key: string };

// Coalesced GETs do not forward per-viewer headers. Keep both reads and
// one-time replies on the board origin, outside the query and HTTP caches.
async function request(viewer: Viewer, signal: AbortSignal, post?: Submission) {
  const path = `/companies/${encodeURIComponent(viewer.companyId)}/coordination/channels/slack`;
  if (signal.aborted) throw signal.reason;
  // Bound the body read as well as dispatch. Session recovery can leave a
  // promise pending until navigation, even after its transport is aborted.
  const controller = new AbortController();
  const cancel = () => controller.abort(signal.reason);
  signal.addEventListener("abort", cancel, { once: true });
  const timeout = setTimeout(() => controller.abort(new DOMException("渠道核对超时", "TimeoutError")), 30_000);
  const interrupted = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
  });
  try {
    const response = requestResponse(post ? `${path}/${post.route}` : path, {
      method: post ? "POST" : "GET",
      headers: {
        "X-Coordination-User-Id": viewer.userId,
        "X-Coordination-Revision": viewer.viewerRevision,
        ...(post && { "Idempotency-Key": post.key }),
      },
      body: post && JSON.stringify(post.command),
      signal: controller.signal, cache: "no-store", mode: "same-origin", redirect: "error",
    });
    return await Promise.race([response.then(res => readApiJson(res)), interrupted]);
  } catch (error) {
    // useResilientFetch treats AbortError as a caller cancellation. A
    // spontaneous interruption still needs an actionable error state.
    if (!signal.aborted && error && typeof error === "object" && "name" in error && error.name === "AbortError") {
      throw new Error("渠道核对中断");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", cancel);
  }
}

function checkViewer(viewer: Viewer, board: SlackChannelBoard) {
  if (board.companyId !== viewer.companyId || board.userId !== viewer.userId) {
    throw new ApiError("登录身份已变化", 401, null);
  }
  if (board.viewerRevision !== viewer.viewerRevision || (board.canManage && !viewer.roles.includes("owner"))) {
    throw new ApiError("成员权限已变化", 412, null);
  }
  if (board.accessExpiresAt && Date.parse(board.accessExpiresAt) <= Date.now()) {
    throw new ApiError("渠道授权已变化", 412, null);
  }
}

export const slackChannelApi = {
  async board(viewer: Viewer, signal: AbortSignal) {
    const result = slackChannelBoardSchema.safeParse(await request(viewer, signal));
    if (!result.success) throw new Error("无法核对渠道状态");
    checkViewer(viewer, result.data);
    return result.data;
  },

  async command(viewer: Viewer, command: SlackChannelCommand, key: string, signal: AbortSignal) {
    const result = slackChannelResultSchema.safeParse(await request(viewer, signal, { route: "commands", command, key }));
    if (!result.success || (result.data.nonce && command.action !== "issueNonce")) {
      throw new Error("无法核对渠道操作回执");
    }
    checkViewer(viewer, result.data.board);
    return result.data;
  },

  async receipt(viewer: Viewer, command: SlackChannelCommand, key: string, signal: AbortSignal) {
    const result = slackChannelResultSchema.safeParse(await request(viewer, signal, { route: "receipt", command, key }));
    if (!result.success || !result.data.receipt.replayed || result.data.nonce !== null) {
      throw new Error("无法核对原操作回执");
    }
    checkViewer(viewer, result.data.board);
    return result.data;
  },
};
