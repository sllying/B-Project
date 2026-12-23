import { and, eq, sql } from "drizzle-orm";
import {
  industryArrivals as arrivals, industryInspections as inspections, industryLines as purchases,
} from "@paperclipai/db";
import type { IndustryArrival, IndustryCommand, IndustryReconciliation, QuoteEvidence } from "@paperclipai/shared";
import { conflict, unprocessable } from "../../errors.js";
import { assertVersion, invisible } from "../coordination/context.js";
import { requireSubstance, sameEvidence } from "../coordination/responsibility-rules.js";
import { assertPurchaseSource, comparableEvidence, purchaseKey } from "./batch-rules.js";
import type { BatchContext } from "./context.js";

type Command = Extract<IndustryCommand, { action: "receive" | "inspect" }>;
type Ledger = typeof purchases | typeof arrivals | typeof inspections;

function inBatch(ctx: BatchContext, table: Ledger, lineId?: string) {
  return and(
    eq(table.companyId, ctx.companyId), eq(table.quoteId, ctx.quoteId), eq(table.batchId, ctx.batch.id),
    lineId === undefined ? undefined : eq(table.lineId, lineId),
  );
}

function checkBatch(ctx: BatchContext) {
  if (ctx.batch.companyId !== ctx.companyId || ctx.batch.quoteId !== ctx.quoteId ||
      ctx.batch.issueId !== ctx.issueId || ctx.role === "viewer") throw invisible();
}

function inconsistent(): never {
  throw conflict("采购、到货和检验凭据不一致，请人工核对原单与登记版本");
}

// The common handler holds the Issue, quote and batch locks and verifies
// current assignments even on replay. A write advances the batch exactly once.
// Never re-open the linked Issue or update a purchasing/acceptance decision.
export async function reconciliationCommand(ctx: BatchContext, command: Command): Promise<void> {
  checkBatch(ctx);
  if (!ctx.roles.includes(command.action) || command.quoteId !== ctx.quoteId ||
      command.batchId !== ctx.batch.id) throw invisible();
  assertVersion(ctx.batch.version - 1, command.expectedVersion);
  const { lineId, document } = command;
  const [line] = await ctx.tx.select().from(purchases).where(inBatch(ctx, purchases, lineId));
  if (!line) throw invisible();
  if (line.status !== "registered") throw conflict("请先核实采购凭据并完成该行登记");
  assertPurchaseSource(line, ctx.sourceLines.find((item) => item.lineId === lineId));
  if (line.batchVersion >= ctx.batch.version || (line.outcome === "unknown" && !line.evidence)) inconsistent();
  requireSubstance(document.system, document.number, document.position, document.evidence.source, document.evidence.version);
  // Compare aliases on both sides, preserving the original document in the ledger.
  const submitted = comparableEvidence(document.evidence);
  const reused = (ref: QuoteEvidence) => sameEvidence(submitted, comparableEvidence(ref));
  if (reused(line.source) || reused(line.document.evidence) || (line.evidence && reused(line.evidence))) {
    throw unprocessable("请填写本次独立凭据的来源和版本，不能沿用询价或采购依据");
  }

  const fact = {
    companyId: ctx.companyId, quoteId: ctx.quoteId, batchId: ctx.batch.id, lineId,
    batchVersion: ctx.batch.version, actorUserId: ctx.userId, actorGeneration: ctx.generation,
    document, effectKey: purchaseKey(document), createdAt: sql`clock_timestamp()`,
  };
  // Counts are read after serialization on this batch. The company-wide
  // document indexes arbitrate races involving another batch or another key.
  if (command.action === "receive") {
    const [sum] = await ctx.tx.select({
      received: sql`coalesce(sum(${arrivals.quantity}), 0)`.mapWith(Number),
    }).from(arrivals).where(inBatch(ctx, arrivals, lineId));
    if (!sum || !Number.isSafeInteger(sum.received) || sum.received < 0 || sum.received > line.quantity) inconsistent();
    if (command.quantity > line.quantity - sum.received) {
      throw unprocessable("实收数量超过该采购行未到数量，请核对分批到货凭据");
    }
    const [added] = await ctx.tx.insert(arrivals).values({ ...fact, quantity: command.quantity })
      .onConflictDoNothing().returning({ id: arrivals.id });
    if (!added) throw conflict("该到货凭据不可用于本次登记，请核对原单及行位");
    return;
  }

  // A rejected unit has already been inspected. It is a manual discrepancy,
  // never fresh capacity to inspect again or to receive a second time.
  const [arrival] = await ctx.tx.select({
    quantity: arrivals.quantity, batchVersion: arrivals.batchVersion, document: arrivals.document,
    inspected: sql`coalesce(sum(${inspections.qualified}::bigint + ${inspections.rejected}), 0)`.mapWith(Number),
  }).from(arrivals).leftJoin(inspections, and(
    inBatch(ctx, inspections, lineId), eq(inspections.arrivalId, arrivals.id),
  )).where(and(inBatch(ctx, arrivals, lineId), eq(arrivals.id, command.arrivalId)))
    .groupBy(arrivals.id, arrivals.quantity, arrivals.batchVersion, arrivals.document);
  if (!arrival) throw invisible();
  if (reused(arrival.document.evidence)) {
    throw unprocessable("请填写检验凭据的来源和版本，不能沿用到货依据");
  }
  if (arrival.batchVersion <= line.batchVersion || arrival.batchVersion >= ctx.batch.version ||
      !Number.isSafeInteger(arrival.inspected) || arrival.inspected < 0 ||
      arrival.inspected > arrival.quantity || arrival.quantity > line.quantity) inconsistent();
  if (command.qualified + command.rejected > arrival.quantity - arrival.inspected) {
    throw unprocessable("合格与不合格之和超过这次到货的待检数量，请核对检验凭据");
  }
  const [added] = await ctx.tx.insert(inspections).values({
    ...fact, arrivalId: command.arrivalId, qualified: command.qualified, rejected: command.rejected,
  }).onConflictDoNothing().returning({ id: inspections.id });
  if (!added) throw conflict("该检验凭据不可用于本次登记，请核对原单及行位");
}

function publicFields(table: typeof arrivals | typeof inspections) {
  return {
    id: table.id, lineId: table.lineId, document: table.document, batchVersion: table.batchVersion,
    actorUserId: table.actorUserId, createdAt: table.createdAt,
  };
}

// Read each ledger once per authorized batch. Keep the two child collections
// separate: joining a delivery to multiple inspections would multiply receipts.
export async function readReconciliation(ctx: BatchContext): Promise<Map<string, IndustryReconciliation>> {
  checkBatch(ctx);
  if (ctx.role !== "owner" && !ctx.roles.some((role) => role !== "review")) throw invisible();
  const lines = await ctx.tx.select({
    lineId: purchases.lineId, quantity: purchases.quantity, batchVersion: purchases.batchVersion,
  }).from(purchases).where(and(inBatch(ctx, purchases), eq(purchases.status, "registered")));
  const result = new Map<string, IndustryReconciliation>();
  const registeredAt = new Map<string, number>();
  for (const line of lines) {
    if (line.batchVersion > ctx.batch.version || line.quantity <= 0 || result.has(line.lineId)) inconsistent();
    registeredAt.set(line.lineId, line.batchVersion);
    result.set(line.lineId, {
      received: 0, qualified: 0, rejected: 0, pending: 0, outstanding: line.quantity, arrivals: [],
    });
  }
  if (!lines.length) return result;

  const deliveries = await ctx.tx.select({
    ...publicFields(arrivals), quantity: arrivals.quantity,
  }).from(arrivals).where(inBatch(ctx, arrivals)).orderBy(arrivals.batchVersion, arrivals.id);
  const byId = new Map<string, { lineId: string; arrival: IndustryArrival }>();
  for (const { lineId, createdAt, ...row } of deliveries) {
    const line = result.get(lineId);
    const purchaseVersion = registeredAt.get(lineId);
    if (!line || byId.has(row.id) || row.quantity <= 0 || row.quantity > line.outstanding ||
        !purchaseVersion || row.batchVersion <= purchaseVersion || row.batchVersion > ctx.batch.version) inconsistent();
    const arrival: IndustryArrival = {
      ...row, createdAt: createdAt.toISOString(), pending: row.quantity, inspections: [],
    };
    byId.set(row.id, { lineId, arrival });
    line.arrivals.push(arrival);
    line.received += row.quantity;
    line.pending += row.quantity;
    line.outstanding -= row.quantity;
  }

  const checks = await ctx.tx.select({
    ...publicFields(inspections), arrivalId: inspections.arrivalId,
    qualified: inspections.qualified, rejected: inspections.rejected,
  }).from(inspections).where(inBatch(ctx, inspections)).orderBy(inspections.batchVersion, inspections.id);
  for (const { lineId, arrivalId, createdAt, ...row } of checks) {
    const line = result.get(lineId);
    const delivery = byId.get(arrivalId);
    const count = row.qualified + row.rejected;
    if (!line || delivery?.lineId !== lineId || row.qualified < 0 || row.rejected < 0 ||
        count <= 0 || count > delivery.arrival.pending || row.batchVersion <= delivery.arrival.batchVersion ||
        row.batchVersion > ctx.batch.version) inconsistent();
    delivery.arrival.inspections.push({ ...row, createdAt: createdAt.toISOString() });
    delivery.arrival.pending -= count;
    line.pending -= count;
    line.qualified += row.qualified;
    line.rejected += row.rejected;
  }
  return result;
}
