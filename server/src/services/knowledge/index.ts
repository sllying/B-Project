import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  knowledgeBoardSchema, knowledgeCommandSchema, knowledgeIdempotencyKeySchema, knowledgePreviewInputSchema,
  knowledgePreviewSchema, knowledgeReceiptSchema, knowledgeRevisionSchema, type KnowledgeReceipt,
} from "@paperclipai/shared";
import { conflict, HttpError, unprocessable } from "../../errors.js";
import { withCoordination } from "../coordination/access.js";
import { changedViewer, invisible, type CoordinationContext } from "../coordination/context.js";
import { lockedQuote } from "../industry/access.js";
import type { Principal } from "../quote-access.js";
import { postgresErrorCode } from "../transient-lock-contention.js";
import { requireFinalize, requireOwner } from "./access.js";
import { board } from "./board.js";
import { ruleLimit, type KnowledgeContext } from "./context.js";
import { preview, record } from "./decisions.js";
import { govern } from "./governance.js";
import { authorizedReplay, lockRequest, recordReceipt } from "./receipts.js";

async function openQuote(ctx: CoordinationContext, quoteId: string, write: boolean): Promise<KnowledgeContext> {
  if (ctx.role === "viewer") throw invisible();
  // Even historical reads and receipt checks must not observe a partial
  // publication or run under a clock taken before a blocking lock.
  await ctx.tx.execute(sql`select knowledge.lock_company(${ctx.companyId}::uuid)`);
  const quote = await lockedQuote(ctx, quoteId, write);
  await requireFinalize(quote);
  return quote;
}

function revision(value: string) {
  const result = knowledgeRevisionSchema.safeParse(value);
  if (!result.success) throw changedViewer();
  return result.data;
}

// Keep SQL, parameters and projection errors out of request diagnostics.
// Never retry a write with an unknown commit outcome.
async function guarded<T>(run: () => Promise<T>) {
  try {
    return await run();
  } catch (error) {
    switch (postgresErrorCode(error)) {
      case "42501": throw invisible();
      case "54000": throw ruleLimit();
      case "23505":
      case "23514": throw conflict("请刷新核对规则状态和原操作回执");
      // These SQLSTATEs escape withCoordination after transaction rollback.
      // Transport failures still require checking the original receipt.
      case "40P01":
      case "55P03": throw conflict("其他操作正在处理，请刷新后重新核对");
      case "40001": throw conflict("规则状态已变化，请刷新后重新核对");
    }
    if (error instanceof HttpError) throw error;
    throw new HttpError(503, "暂时无法核对，请使用原操作编号查询回执");
  }
}

export function knowledgeService(db: Db) {
  function request(
    actor: Principal, viewer: string, raw: unknown, key: string | undefined, write: boolean,
  ): Promise<KnowledgeReceipt> {
    return guarded(() => withCoordination(db, actor, revision(viewer), write, async (ctx) => {
      const input = knowledgeCommandSchema.safeParse(raw);
      const token = knowledgeIdempotencyKeySchema.safeParse(key);
      if (!input.success || !token.success) throw unprocessable("请检查核对操作、版本和操作编号");
      const command = input.data;
      const identity = await lockRequest(ctx, token.data, command);
      const quote = await openQuote(ctx, command.quoteId, write);
      const prior = await authorizedReplay(quote, identity, command);
      if (prior) return knowledgeReceiptSchema.parse(prior);
      if (!write) throw invisible();

      const effect = command.action === "confirm" ? await record(quote, command) : await govern(quote, command);
      return knowledgeReceiptSchema.parse(await recordReceipt(quote, identity, command, effect));
    }));
  }

  return {
    board: (actor: Principal, quoteId: string) =>
      guarded(() => withCoordination(db, actor, null, false,
        async (ctx) => board(await openQuote(ctx, quoteId, false)),
        (result, accessExpiresAt) => knowledgeBoardSchema.parse({ ...result, accessExpiresAt }))),
    preview: (actor: Principal, viewer: string, raw: unknown) =>
      guarded(() => withCoordination(db, actor, revision(viewer), false, async (ctx) => {
        const input = knowledgePreviewInputSchema.safeParse(raw);
        if (!input.success) throw unprocessable("请检查签验行、版本和核对时点");
        const quote = await openQuote(ctx, input.data.quoteId, false);
        requireOwner(quote);
        return preview(quote, input.data);
      }, (result, accessExpiresAt) => knowledgePreviewSchema.parse({ ...result, accessExpiresAt }))),
    command: (actor: Principal, viewer: string, raw: unknown, key?: string) =>
      request(actor, viewer, raw, key, true),
    receipt: (actor: Principal, viewer: string, raw: unknown, key?: string) =>
      request(actor, viewer, raw, key, false),
  };
}
