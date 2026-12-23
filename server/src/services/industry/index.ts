import { and, eq, sql } from "drizzle-orm";
import { industryBatches as batches, type Db } from "@paperclipai/db";
import {
  industryBoardSchema, industryCommandSchema, industryDetailSchema, industryIdempotencyKeySchema, industryResultSchema,
  type IndustryCommand, type IndustryResult,
} from "@paperclipai/shared";
import { conflict, unprocessable } from "../../errors.js";
import { withCoordination } from "../coordination/access.js";
import { assertVersion, invisible, type CoordinationContext } from "../coordination/context.js";
import type { Principal } from "../quote-access.js";
import { postgresErrorCode } from "../transient-lock-contention.js";
import {
  batchContext, batchScope, lockedQuote, reassign, recordAssignments, sourceLines, validateRoster,
} from "./access.js";
import { confirm, preflight, reconcile, retry } from "./batch.js";
import type { BatchContext } from "./context.js";
import { board, detail, snapshot } from "./dashboard.js";
import { authorizedReplay, lockRequest, recordReceipt } from "./receipts.js";
import { reconciliationCommand } from "./reconciliation.js";
import { assertReportSchedule, reportCommand } from "./report.js";

type BatchWrite = Exclude<Extract<IndustryCommand, { batchId: string }>, { action: "preflightRetry" }>;

// Drizzle wraps driver errors. Match both fields on the same error, as for
// the P1/P2 Issue guards, without inspecting SQL text or bound parameters.
function isIndustryEvidenceGuard(error: unknown) {
  for (let depth = 0; error && typeof error === "object" && depth < 6; depth++) {
    const pg = error as { code?: string; constraint_name?: string; constraint?: string; cause?: unknown };
    if (pg.code === "23514" && (pg.constraint_name ?? pg.constraint) === "industry_evidence_guard") return true;
    error = pg.cause;
  }
  return false;
}

async function apply(ctx: BatchContext, command: BatchWrite) {
  switch (command.action) {
    case "assign": return reassign(ctx, command);
    case "retry": return retry(ctx, command);
    case "reconcile": return reconcile(ctx, command);
    case "receive":
    case "inspect": return reconciliationCommand(ctx, command);
    case "submitReport":
    case "reviewReport": return reportCommand(ctx, command, await snapshot(ctx));
    default: throw invisible();
  }
}

async function execute(ctx: CoordinationContext, command: IndustryCommand, key: string): Promise<IndustryResult> {
  const request = await lockRequest(ctx, key, command);
  const quote = await lockedQuote(ctx, command.quoteId, true);
  if (command.action === "preflight" || command.action === "confirm") {
    const replay = await authorizedReplay(quote, command, request);
    if (replay && command.action === "confirm") return { action: command.action, receipt: replay };
    assertVersion(quote.quoteVersion, command.quoteVersion);
    quote.assignments = await validateRoster(quote, command.assignments);
    quote.sourceLines = await sourceLines(quote);
    if (command.action === "preflight") {
      assertReportSchedule(command.schedule, await quote.now());
      return { action: command.action, preflight: await preflight(quote, command) };
    }
    const batchId = await confirm(quote, command);
    await recordAssignments(quote, batchId, 1, quote.assignments);
    return { action: command.action, receipt: await recordReceipt(quote, request, command.action, batchId, 1) };
  }

  const scope = batchScope(quote, command.batchId);
  const [batch] = await ctx.tx.select().from(batches).where(scope).for("update");
  if (!batch) throw invisible();
  const current = await batchContext(quote, batch);
  const replay = await authorizedReplay(current, command, request);
  if (replay && command.action !== "preflightRetry") return { action: command.action, receipt: replay };
  assertVersion(batch.version, command.expectedVersion);
  if (command.action === "preflightRetry" || command.action === "retry") {
    current.assignments = await validateRoster(current, current.assignments);
    current.sourceLines = await sourceLines(current);
    if (command.action === "preflightRetry") {
      return { action: command.action, preflight: await preflight(current, command) };
    }
  } else if (command.action === "reconcile" || command.action === "receive" || command.action === "inspect") {
    current.sourceLines = await sourceLines(current, batch.id);
  }

  // Every branch writes facts at precisely this version. Any rejection, even
  // a result validation failure, rolls it back with the facts and audit row.
  const [updated] = await ctx.tx.update(batches)
    .set({ version: batch.version + 1, updatedAt: sql`clock_timestamp()` })
    .where(and(scope, eq(batches.version, command.expectedVersion))).returning();
  if (!updated) throw invisible();
  if (updated.version !== batch.version + 1) throw conflict("请刷新核对批次版本");
  await apply({ ...current, batch: updated }, command);
  return { action: command.action, receipt: await recordReceipt(current, request, command.action, batch.id, updated.version) };
}

export function industryService(db: Db) {
  return {
    board: (actor: Principal) => withCoordination(db, actor, null, false, board,
      (result, accessExpiresAt) => industryBoardSchema.parse({ ...result, accessExpiresAt })),
    detail: (actor: Principal, revision: string, quoteId: string) =>
      withCoordination(db, actor, revision, false, (ctx) => detail(ctx, quoteId),
        (result, accessExpiresAt) => industryDetailSchema.parse({ ...result, accessExpiresAt })),
    command: (actor: Principal, revision: string, body: unknown, key?: string) =>
      withCoordination(db, actor, revision, true, async (ctx) => {
        const input = industryCommandSchema.safeParse(body);
        const token = industryIdempotencyKeySchema.safeParse(key);
        if (!input.success) throw unprocessable("请检查跟办操作、版本、数量与凭证编号");
        if (!token.success) throw unprocessable("请提供有效的操作编号 Idempotency-Key");
        return industryResultSchema.parse(await execute(ctx, input.data, token.data));
      }).catch((error: unknown) => {
        // A live RLS check can still reject the write after a lock wait.
        // Never expose SQL parameters or identify a hidden batch.
        if (postgresErrorCode(error) === "42501") throw invisible();
        // Same rejection as requireNewEvidence for history visible to the caller.
        if (isIndustryEvidenceGuard(error)) throw conflict("该证据版本已登记，请提供新的依据");
        throw error;
      }),
  };
}
