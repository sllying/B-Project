import type { Db } from "@paperclipai/db";
import type { SQL } from "drizzle-orm";
import { conflict, HttpError } from "../../errors.js";
import { postgresErrorCode } from "../transient-lock-contention.js";

// Both the native accounting callback and P2 savepoint supply this capability.
// Do not acquire another connection, create a transaction, or retry a statement.
export type WalletTx = Pick<Db, "execute">;

export async function walletQuery<T extends Record<string, unknown>>(tx: WalletTx, query: SQL) {
  try {
    return await tx.execute<T>(query);
  } catch (error) {
    // Drizzle's message and cause may contain the candidate, operation evidence
    // or other bound parameters. Keep only proven transaction rollback codes for
    // the native outer accounting retry classifier.
    const code = postgresErrorCode(error);
    if (code === "P0001" || code === "23514" || code === "23505") throw conflict("积分操作未获受理，请核对原回执");
    const failure = new HttpError(503, "积分账目暂不可核对，请先查询原回执");
    if (code === "40001" || code === "40P01") throw Object.assign(failure, { code });
    throw failure;
  }
}
