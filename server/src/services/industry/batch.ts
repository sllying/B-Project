import { and, eq, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import {
  industryBatches as batches, industryLineHistory as history, industryLines as lines,
} from "@paperclipai/db";
import type {
  IndustryCommand, IndustryLine, IndustryLineHistory, IndustryPreflight, IndustrySelection, QuoteEvidence,
} from "@paperclipai/shared";
import { conflict } from "../../errors.js";
import { assertVersion, invisible } from "../coordination/context.js";
import {
  assertConfirmed, assertPurchaseSource, assertRetryable, purchaseKey, resolveUnknown, reviewPurchases, type Allocation,
} from "./batch-rules.js";
import type { BatchContext, IndustryContext } from "./context.js";
import { assertReportSchedule } from "./report-calendar.js";

type Command<A extends IndustryCommand["action"]> = Extract<IndustryCommand, { action: A }>;
type Preview = Command<"preflight" | "preflightRetry">;
type Purchase = typeof lines.$inferSelect;
type Reviewed = ReturnType<typeof reviewPurchases>["rows"][number];

function inBatch(ctx: BatchContext, table: typeof lines | typeof history, lineId?: string) {
  return and(
    eq(table.companyId, ctx.companyId), eq(table.quoteId, ctx.quoteId), eq(table.batchId, ctx.batch.id),
    lineId === undefined ? undefined : eq(table.lineId, lineId),
  );
}

function checkBatch(ctx: BatchContext, batchId: string) {
  const { batch } = ctx;
  if (batch.companyId !== ctx.companyId || batch.issueId !== ctx.issueId || batch.quoteId !== ctx.quoteId ||
      batch.id !== batchId || ctx.role === "viewer") throw invisible();
}

async function currentLine(ctx: BatchContext, lineId: string) {
  const [line] = await ctx.tx.select().from(lines).where(inBatch(ctx, lines, lineId));
  if (!line) throw invisible();
  return line;
}

// The common entry point holds the Issue FOR UPDATE and the quote FOR SHARE.
// Read the entire quote, not just selected IDs: unselected legacy rows may
// have acquired their original SKU in a previous batch. Do not lock these
// reads: the UPDATE policy hides registered rows even from the owner.
async function allocations(ctx: IndustryContext) {
  const rows = await ctx.tx.select({
    lineId: lines.lineId,
    reserved: sql`sum(${lines.quantity})`.mapWith(Number),
    unknown: sql<boolean>`bool_or(${lines.status} = 'unknown')`,
    originalSku: lines.originalSku,
  }).from(lines).where(and(
    eq(lines.companyId, ctx.companyId), eq(lines.quoteId, ctx.quoteId), ne(lines.status, "failed"),
  )).groupBy(lines.lineId, lines.originalSku);
  const signed = new Set(ctx.sourceLines.map((source) => source.lineId));
  const result = new Map<string, Allocation>();
  for (const { lineId, ...row } of rows) {
    if (!signed.has(lineId) || result.has(lineId) || row.originalSku === null) throw invisible();
    result.set(lineId, row);
  }
  return result;
}

// Different Issues can represent the same external purchase. Serialize only
// the selected effects, in a stable order, then check in a fresh statement.
// The partial company-wide unique index also guards other writers. The
// scoped SQL predicate never returns another batch's identity or records.
async function takenEffects(ctx: IndustryContext, keys: string[], write: boolean) {
  const requested = sql`jsonb_array_elements_text(${JSON.stringify(keys)}::text::jsonb) as requested(effect)`;
  if (write) {
    await ctx.tx.execute(sql`
      select pg_advisory_xact_lock(lock_id) from (
        select distinct hashtextextended('industry.purchase:' || ${ctx.companyId}::text || ':' || effect, 0) as lock_id
        from ${requested} order by lock_id
      ) ordered_locks`);
  }
  const rows = await ctx.tx.execute<{ effect: string; taken: boolean | null }>(sql`
    select effect, industry.purchase_taken(${ctx.companyId}::uuid, ${ctx.quoteId}::uuid, effect) as taken
    from ${requested}`);
  if (rows.length !== keys.length || rows.some(({ taken }) => typeof taken !== "boolean")) throw invisible();
  return new Set(rows.filter(({ taken }) => taken).map(({ effect }) => effect));
}

// Only evidence references are needed, never another batch's full document.
function nonExecutionHistory(ctx: IndustryContext, lineIds: string[], keys: string[]) {
  return ctx.tx.select({
    lineId: history.lineId, effectKey: history.effectKey,
    original: sql<QuoteEvidence>`${history.document}->'evidence'`, evidence: history.evidence,
    batchId: history.batchId, batchVersion: history.batchVersion,
  }).from(history).where(and(
    eq(history.companyId, ctx.companyId), eq(history.quoteId, ctx.quoteId),
    eq(history.status, "failed"), isNotNull(history.evidence),
    or(inArray(history.lineId, lineIds), inArray(history.effectKey, keys)),
  ));
}

// Owner-only in both preflight and commit. purchase_taken returns NULL if
// live owner/Issue access is lost. Under 0523 the same owner can read every
// batch of this quote, regardless of current assignments or creator.
async function purchaseLedger(ctx: IndustryContext, selections: IndustrySelection[], write: boolean, prior?: Purchase) {
  const keys = [...new Set(selections.map(({ document }) => purchaseKey(document)))];
  const taken = await takenEffects(ctx, keys, write);
  const nonExecutions = await nonExecutionHistory(ctx, selections.map((line) => line.lineId), keys);
  // Every reconciled failure must have an append-only history record.
  if (prior?.evidence && !nonExecutions.some((row) => row.batchId === prior.batchId &&
      row.lineId === prior.lineId && row.batchVersion === prior.batchVersion)) throw invisible();
  return { taken, nonExecutions, allocations: await allocations(ctx) };
}

async function openingReview(ctx: IndustryContext, command: Command<"preflight" | "confirm">) {
  if (ctx.role !== "owner" || ctx.quoteId !== command.quoteId) throw invisible();
  assertVersion(ctx.quoteVersion, command.quoteVersion);
  const ledger = await purchaseLedger(ctx, command.lines, command.action === "confirm");
  return reviewPurchases(ctx, command.schedule, command.lines, ledger);
}

async function retryReview(ctx: BatchContext, command: Command<"preflightRetry" | "retry">) {
  if (ctx.role !== "owner" || ctx.quoteId !== command.quoteId) throw invisible();
  checkBatch(ctx, command.batchId);
  const write = command.action === "retry";
  assertVersion(ctx.batch.version - (write ? 1 : 0), command.expectedVersion);
  const prior = await currentLine(ctx, command.line.lineId);
  assertRetryable(prior);
  const selection = [command.line];
  const ledger = await purchaseLedger(ctx, selection, write, prior);
  const review = reviewPurchases(ctx, ctx.batch.schedule, selection, ledger, {
    batchId: ctx.batch.id, expectedVersion: command.expectedVersion, prior,
  });
  return { ...review, prior };
}

export async function preflight(ctx: IndustryContext | BatchContext, command: Preview): Promise<IndustryPreflight> {
  if (command.action === "preflight") return (await openingReview(ctx, command)).preflight;
  if (!("batch" in ctx)) throw invisible();
  return (await retryReview(ctx, command)).preflight;
}

function purchaseFields({ source, selection, effectKey, reason }: Reviewed, digest: string) {
  const { document, outcome, quantity } = selection;
  return {
    lineId: source.lineId, lineVersion: source.lineVersion, lineNo: source.lineNo, source: source.source,
    originalSku: source.originalSku ?? selection.originalSku, sku: source.sku, unit: source.unit,
    acceptedQuantity: source.quantity, quantity, document, effectKey, outcome, reason, digest, evidence: null,
    status: reason ? "failed" : outcome === "verified" ? "registered" : "unknown",
  } satisfies Partial<typeof lines.$inferInsert>;
}

// No external calls. A "registered" row records only the owner's explicit
// verification of an existing document. Failed rows retain a retry target
// but reserve neither quantity nor the company's external document number.
export async function confirm(ctx: IndustryContext, command: Command<"confirm">): Promise<string> {
  const review = await openingReview(ctx, command);
  assertConfirmed(review, command.digest);
  const now = await ctx.now();
  assertReportSchedule(command.schedule, now);
  const { companyId, quoteId, issueId, quoteVersion, userId, generation } = ctx;
  const [batch] = await ctx.tx.insert(batches).values({
    companyId, quoteId, issueId, quoteVersion, schedule: command.schedule, digest: review.preflight.digest,
    createdByUserId: userId, creatorGeneration: generation, createdAt: now, updatedAt: now,
  }).returning({ id: batches.id });
  if (!batch) throw invisible();
  // The insert trigger locks each signed line. Order those locks by stable
  // UUID without changing the approved preview or the line-number display.
  const ordered = review.rows.toSorted((a, b) => a.source.lineId < b.source.lineId ? -1 : a.source.lineId > b.source.lineId ? 1 : 0);
  const inserted = await ctx.tx.insert(lines).values(ordered.map((row) => ({
    ...purchaseFields(row, review.preflight.digest),
    companyId, quoteId, batchId: batch.id, batchVersion: 1, actorUserId: userId, actorGeneration: generation,
    createdAt: now, updatedAt: now,
  }))).returning({ id: lines.lineId });
  if (inserted.length !== review.rows.length) throw conflict("采购登记不完整，请刷新后核对");
  return batch.id;
}

async function changeLine(ctx: BatchContext, prior: Purchase, changes: Partial<typeof lines.$inferInsert>) {
  if (prior.batchVersion >= ctx.batch.version) throw conflict("采购行版本无效，请刷新核对");
  const [changed] = await ctx.tx.update(lines).set({
    ...changes, actorUserId: ctx.userId, actorGeneration: ctx.generation,
    batchVersion: ctx.batch.version, updatedAt: sql`clock_timestamp()`,
  }).where(and(
    inBatch(ctx, lines, prior.lineId), eq(lines.status, prior.status), eq(lines.batchVersion, prior.batchVersion),
  )).returning({ id: lines.lineId });
  if (!changed) throw conflict("采购行状态已变化，请刷新后核对");
}

export async function retry(ctx: BatchContext, command: Command<"retry">): Promise<void> {
  const review = await retryReview(ctx, command);
  assertConfirmed(review, command.digest);
  const { quantity, document, effectKey, outcome, status, digest, originalSku } =
    purchaseFields(review.rows[0], review.preflight.digest);
  await changeLine(ctx, review.prior, {
    quantity, document, effectKey, outcome, status, digest, originalSku, evidence: null, reason: null,
  });
}

export async function reconcile(ctx: BatchContext, command: Command<"reconcile">): Promise<void> {
  checkBatch(ctx, command.batchId);
  if (!ctx.roles.includes("follow") || ctx.quoteId !== command.quoteId) throw invisible();
  assertVersion(ctx.batch.version - 1, command.expectedVersion);
  const line = await currentLine(ctx, command.lineId);
  assertPurchaseSource(line, ctx.sourceLines.find((item) => item.lineId === command.lineId));
  const records = await ctx.tx.select({ evidence: history.evidence, document: history.document })
    .from(history).where(inBatch(ctx, history, line.lineId));
  const previous = records.flatMap(({ evidence, document }) => evidence ? [evidence, document.evidence] : [document.evidence]);
  // A fresh unknown registration cannot make a rejected proof fresh again.
  // This read remains subject to the follower's own batch visibility.
  for (const record of await nonExecutionHistory(ctx, [line.lineId], [line.effectKey])) {
    if (!record.evidence) throw invisible();
    previous.push(record.original, record.evidence);
  }
  await changeLine(ctx, line, resolveUnknown(line, command.outcome, command.evidence, previous));
}

function visibleRevision(line: Purchase): IndustryLineHistory {
  return {
    lineId: line.lineId, lineVersion: line.lineVersion, batchVersion: line.batchVersion, sku: line.sku,
    originalSku: line.originalSku, unit: line.unit, quantity: line.quantity, document: line.document,
    outcome: line.outcome, status: line.status, reason: line.reason, evidence: line.evidence,
    actorUserId: line.actorUserId, updatedAt: line.updatedAt.toISOString(),
  };
}

export async function readBatchLines(ctx: BatchContext): Promise<Omit<IndustryLine, "reconciliation">[]> {
  checkBatch(ctx, ctx.batch.id);
  if (ctx.role !== "owner" && !ctx.roles.some((role) => role !== "review")) throw invisible();
  const current = await ctx.tx.select().from(lines).where(inBatch(ctx, lines)).orderBy(lines.lineNo);
  const revisions = await ctx.tx.select().from(history).where(inBatch(ctx, history)).orderBy(history.batchVersion);
  const byLine = new Map<string, IndustryLineHistory[]>();
  for (const revision of revisions) {
    if (revision.batchVersion > ctx.batch.version) throw conflict("采购行历史版本不一致，请刷新核对");
    const list = byLine.get(revision.lineId) ?? [];
    list.push(visibleRevision(revision));
    byLine.set(revision.lineId, list);
  }
  return current.map((line) => {
    const records = byLine.get(line.lineId);
    if (!records || records.at(-1)?.batchVersion !== line.batchVersion) throw conflict("采购行历史不完整，请刷新核对");
    return {
      ...visibleRevision(line), lineNo: line.lineNo, source: line.source, acceptedQuantity: line.acceptedQuantity,
      history: records,
    };
  });
}
