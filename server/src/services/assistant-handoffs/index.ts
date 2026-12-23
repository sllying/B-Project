import type { Db } from "@paperclipai/db";
import {
  assistantHandoffBoardSchema, assistantHandoffCommandSchema, assistantHandoffIdempotencyKeySchema,
  assistantHandoffWriteResultSchema, type AssistantHandoffWriteResult,
} from "@paperclipai/shared";
import { conflict, HttpError, unprocessable } from "../../errors.js";
import { withCoordination } from "../coordination/access.js";
import { changedViewer, invisible } from "../coordination/context.js";
import type { Principal } from "../quote-access.js";
import { postgresErrorCode } from "../transient-lock-contention.js";
import { handoffSession } from "./access.js";
import { handoffBoard } from "./board.js";
import { acceptOnce, lookupReceipt, type Operation } from "./receipts.js";

function operation(body: unknown, key?: string): Operation {
  const command = assistantHandoffCommandSchema.safeParse(body);
  const token = assistantHandoffIdempotencyKeySchema.safeParse(key);
  if (!command.success || !token.success) throw unprocessable("请核对操作编号、任务包版本和回传格式");
  return { command: command.data, key: token.data };
}

function duplicateRequest(error: unknown) {
  for (let depth = 0; error && typeof error === "object" && depth < 4; depth++) {
    const pg = error as { code?: string; constraint_name?: string; constraint?: string; cause?: unknown };
    if (pg.code === "23505") {
      const name = pg.constraint_name ?? pg.constraint;
      if (name === "assistant_pending_once") return conflict("相同检查已有未决任务包，请先撤回或等其到期");
      if (name === "assistant_request_once") return conflict("操作编号已使用，请核对原回执");
    }
    error = pg.cause;
  }
  return null;
}

// Discard driver SQL, parameters, Zod issues, causes and native error details
// before they can reach request logging. Never retry an uncertain commit.
export function handoffError(error: unknown, committed: boolean) {
  const code = postgresErrorCode(error);
  if (code === "42501") return invisible();
  if (!committed && code === "23505") {
    const duplicate = duplicateRequest(error);
    if (duplicate) return duplicate;
  }
  if (!code && error instanceof HttpError) {
    if ([401, 403, 404].includes(error.status)) return invisible();
    if (error.status === 412) return new HttpError(412, "身份、授权或版本已变化，请刷新后核对");
    if (!committed && error.status === 409) return conflict("请核对原操作、任务状态与候选摘要");
    if (!committed && error.status === 422) return unprocessable("请核对操作编号、任务包版本和回传格式");
  }
  return new HttpError(503, "交接状态暂时无法核对，请用原操作编号查询回执");
}

async function guarded<T>(read: () => Promise<T>, committed = false) {
  try {
    return await read();
  } catch (error) {
    throw handoffError(error, committed);
  }
}

export function assistantHandoffService(db: Db, enabled: boolean) {
  function readReceipt(
    actor: Principal, revision: string, request: Operation, admission?: AssistantHandoffWriteResult["receipt"],
  ) {
    if (!revision) throw changedViewer();
    return withCoordination(db, actor, revision, false, async (ctx) => {
      const session = await handoffSession(ctx, actor.sessionId, enabled);
      return lookupReceipt(ctx, session, request, admission);
    }, (result, accessExpiresAt) => assistantHandoffWriteResultSchema.parse({
      ...result, board: { ...result.board, accessExpiresAt },
    }));
  }

  return {
    board: (actor: Principal, revision: string) => guarded(() => {
      if (!revision) throw changedViewer();
      return withCoordination(db, actor, revision, false, async (ctx) => {
        const session = await handoffSession(ctx, actor.sessionId, enabled);
        return (await handoffBoard(ctx, session)).board;
      }, (board, accessExpiresAt) => assistantHandoffBoardSchema.parse({ ...board, accessExpiresAt }));
    }),

    receipt: (actor: Principal, revision: string, body: unknown, key?: string) =>
      guarded(() => readReceipt(actor, revision, operation(body, key))),

    async command(actor: Principal, revision: string, body: unknown, key?: string) {
      // The dedicated revoke guard allows even a demoted, still active
      // member to withdraw their own grant. Require a revision on that path.
      if (!revision) throw changedViewer();
      const { request, admission } = await guarded(async () => {
        const request = operation(body, key);
        const admission = await withCoordination(db, actor, revision, request.command.action !== "revoke", async (ctx) => {
          const session = await handoffSession(ctx, actor.sessionId, enabled);
          return acceptOnce(ctx, session, request);
        });
        return { request, admission };
      });
      // Commit before refreshing other cards. A projection failure cannot
      // roll back a withdrawal or authorize reissuing a lost package.
      return guarded(() => readReceipt(actor, revision, request, admission), true);
    },
  };
}
