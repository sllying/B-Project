import type { Db } from "@paperclipai/db";
import {
  deviceBoardSchema, deviceIdempotencyKeySchema, deviceWriteResultSchema, type DeviceWriteResult,
} from "@paperclipai/shared";
import { HttpError, unprocessable } from "../../errors.js";
import { withCoordination } from "../coordination/access.js";
import { invisible } from "../coordination/context.js";
import type { Principal } from "../quote-access.js";
import { postgresErrorCode } from "../transient-lock-contention.js";
import { deviceSession } from "./access.js";
import { deviceBoard } from "./board.js";
import { acceptOnce, lookupReceipt, type DeviceOperation } from "./receipts.js";
import { parseDeviceCommand } from "./signatures.js";

function operation(raw: unknown, key?: string): DeviceOperation {
  const command = parseDeviceCommand(raw);
  const token = deviceIdempotencyKeySchema.safeParse(key);
  if (!command || !token.success) throw unprocessable("请核对设备操作和请求编号");
  return { command, key: token.data };
}

export function deviceService(db: Db, origin: string | null) {
  function readReceipt(
    actor: Principal, revision: string, request: DeviceOperation, admission?: DeviceWriteResult["receipt"],
  ) {
    return withCoordination(db, actor, revision, false, async (ctx) => {
      const session = await deviceSession(ctx, actor.sessionId);
      return lookupReceipt(ctx, actor.sessionId, session.active ? origin : null, session.expiresAt, request, admission);
    }, (result, accessExpiresAt) => deviceWriteResultSchema.parse({
      ...result, board: { ...result.board, accessExpiresAt },
    }));
  }

  return {
    board: (actor: Principal, revision: string) => withCoordination(db, actor, revision, false, async (ctx) => {
      const session = await deviceSession(ctx, actor.sessionId);
      const { board } = await deviceBoard(ctx, actor.sessionId, session.active ? origin : null, session.expiresAt);
      return board;
    }, (board, accessExpiresAt) => deviceBoardSchema.parse({ ...board, accessExpiresAt })),

    receipt: (actor: Principal, revision: string, raw: unknown, key?: string) =>
      readReceipt(actor, revision, operation(raw, key)),

    async command(actor: Principal, revision: string, raw: unknown, key?: string) {
      const request = operation(raw, key);
      const admission = await withCoordination(db, actor, revision, true, async (ctx) => {
        const session = await deviceSession(ctx, actor.sessionId);
        return acceptOnce(ctx, actor.sessionId, session.active ? origin : null, request);
      });
      // Commit first, especially for revocation. A failed board refresh cannot
      // undo an accepted command or turn it into a retryable write conflict.
      try {
        return await readReceipt(actor, revision, request, admission);
      } catch (error) {
        if (error instanceof HttpError && [401, 403, 404, 412].includes(error.status)) throw error;
        if (postgresErrorCode(error) === "42501") throw invisible();
        throw new HttpError(503, "请先核对原操作");
      }
    },
  };
}
