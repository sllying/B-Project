import { and, eq, sql } from "drizzle-orm";
import { authSessions, type Db } from "@paperclipai/db";
import {
  executionCommandSchema, executionIdempotencyKeySchema, type ExecutionCommand,
} from "@paperclipai/shared";
import { unprocessable } from "../../errors.js";
import { withAccountingTransaction } from "../accounting-transaction.js";
import { withCoordination, type ProjectionContext } from "../coordination/access.js";
import { invisible, type CoordinationContext } from "../coordination/context.js";
import type { Principal } from "../quote-access.js";

export type ExecutionRequest = { command: ExecutionCommand; key: string };

export function parseRequest(body: unknown, key?: string): ExecutionRequest {
  const input = executionCommandSchema.safeParse(body);
  const token = executionIdempotencyKeySchema.safeParse(key);
  if (!input.success || !token.success) throw unprocessable("请核对操作、编号、版本和授权内容");
  return { command: input.data, key: token.data };
}

// P1 already locks the session and checks it on both sides of the savepoint.
// Bound both the displayed preview and the signed offer by that same session,
// even for owners with indefinite grants.
async function bindSessionDeadline(ctx: CoordinationContext, actor: Principal) {
  const [session] = await ctx.tx.select({ expiresAt: authSessions.expiresAt }).from(authSessions).where(and(
    eq(authSessions.id, actor.sessionId), eq(authSessions.userId, ctx.userId),
    sql`${authSessions.expiresAt} > clock_timestamp()`,
  ));
  if (!session?.expiresAt) throw invisible();
  ctx.validUntil(session.expiresAt, true);
}

export function withExecutionView<T>(
  db: Db, actor: Principal, revision: string | null, read: (ctx: ProjectionContext) => Promise<T>,
  finalize?: (result: T, accessExpiresAt: string | null) => T,
) {
  return withCoordination(db, actor, revision, false, async (ctx) => {
    await bindSessionDeadline(ctx, actor);
    return read(ctx);
  }, finalize);
}

export async function withExecutionCommand<T>(
  db: Db, actor: Principal, revision: string, command: ExecutionCommand,
  run: (ctx: CoordinationContext) => Promise<T>,
) {
  const admit = (connection: Db) => withCoordination(connection, actor, revision, true, async (ctx) => {
    if (command.action === "setBudget" && ctx.role !== "owner") throw invisible();
    await bindSessionDeadline(ctx, actor);
    return run(ctx);
  });
  if (command.action !== "setBudget") return admit(db);

  // Release the preflight session and membership locks before contending for
  // the company lock. The write rechecks both and the owner role under it.
  const owner = await withCoordination(db, actor, revision, false, async (ctx) => ctx.role === "owner");
  if (!owner) throw invisible();
  return db.transaction(async (tx) => {
    // The native helper locks the company before invoking its callback. Set
    // the local timeout first, then use its savepoint on this connection.
    await tx.execute(sql`set local lock_timeout = '5s'`);
    return withAccountingTransaction(tx as unknown as Db, actor.companyId, admit);
  });
}
