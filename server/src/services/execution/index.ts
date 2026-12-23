import type { Db } from "@paperclipai/db";
import {
  executionBoardSchema, executionCardSchema, executionWriteResultSchema,
  type ExecutionCommand, type ExecutionWriteResult,
} from "@paperclipai/shared";
import { conflict, HttpError } from "../../errors.js";
import { invisible, type CoordinationContext } from "../coordination/context.js";
import type { Principal } from "../quote-access.js";
import { postgresErrorCode } from "../transient-lock-contention.js";
import { executionDetail, prepareExecution } from "./action.js";
import { setExecutionBudget } from "./budget.js";
import { parseRequest, withExecutionCommand, withExecutionView } from "./context.js";
import { dashboard } from "./dashboard.js";
import { executionEnabled } from "./decision.js";
import { acceptOnce, lookupReceipt } from "./receipts.js";

function pendingReceipt() {
  return new HttpError(503, "请先核对原操作");
}

function prepare(db: Db, ctx: CoordinationContext, actor: Principal, command: ExecutionCommand, id: string) {
  if (command.action === "setBudget") return setExecutionBudget(ctx, command, id);
  if (command.action !== "review" && command.action !== "cancel" && !executionEnabled()) {
    throw conflict("当前未开放付费建议");
  }
  return prepareExecution(db, ctx, actor, command, id);
}

export function executionService(db: Db) {
  return {
    board: (actor: Principal) => withExecutionView(db, actor, null, dashboard,
      (board, accessExpiresAt) => executionBoardSchema.parse({ ...board, accessExpiresAt })),

    detail: (actor: Principal, issueId: string) =>
      withExecutionView(db, actor, null, async (ctx) => {
        const card = await executionDetail(db, ctx, actor, issueId);
        if (card.issueId !== issueId || card.companyId !== ctx.companyId ||
            card.userId !== ctx.userId || card.viewerRevision !== ctx.viewerRevision) throw invisible();
        if (card.accessExpiresAt) ctx.validUntil(new Date(card.accessExpiresAt), true);
        return card;
      }, (card, accessExpiresAt) => executionCardSchema.parse({ ...card, accessExpiresAt })),

    receipt: (actor: Principal, revision: string, body: unknown, key?: string) =>
      withExecutionView(db, actor, revision, (ctx) => lookupReceipt(ctx, parseRequest(body, key))),

    async command(actor: Principal, revision: string, body: unknown, key?: string): Promise<ExecutionWriteResult> {
      const request = parseRequest(body, key);
      const admission = await withExecutionCommand(db, actor, revision, request.command, (ctx) =>
        acceptOnce(ctx, request, (id) => prepare(db, ctx, actor, request.command, id)));

      // At this point the outer transaction, including the session lock, is
      // closed. Only the winning admission can cross the dispatch boundary.
      if (admission.afterCommit) {
        try {
          await admission.afterCommit();
        } catch {
          // A lost response does not imply a failed operation. Leave the
          // immutable receipt intact for lookup and the native recovery path.
          throw pendingReceipt();
        }
      }

      // Never reuse a pre-dispatch projection. Session expiry, a handover or
      // revocation during provider work can invalidate even the receipt id.
      try {
        return await withExecutionView(db, actor, revision, async (ctx) => {
          const receipt = await lookupReceipt(ctx, request);
          if (receipt.id !== admission.id) throw pendingReceipt();
          return { receipt: { ...receipt, replayed: admission.replayed }, board: await dashboard(ctx) };
        }, ({ receipt, board }, accessExpiresAt) =>
          executionWriteResultSchema.parse({ receipt, board: { ...board, accessExpiresAt } }));
      } catch (error) {
        // Only a denial from the fresh access check can invalidate the viewer.
        // A projection conflict cannot undo the commit. Drop driver details
        // and preserve the original key for a read-only receipt lookup.
        if (error instanceof HttpError) {
          if ([401, 403, 404, 412].includes(error.status)) throw error;
        } else if (postgresErrorCode(error) === "42501") {
          throw invisible();
        }
        throw pendingReceipt();
      }
    },
  };
}
