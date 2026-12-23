import { and, asc, eq, sql } from "drizzle-orm";
import {
  industryBatches as batches, quoteCommandReceipts as receipts, quoteLineHistory as history, quoteLines, quotes,
} from "@paperclipai/db";
import {
  quoteDecisionSchema, quoteLineStatusSchema, quoteRequirementSchema, type QuoteLine,
} from "@paperclipai/shared";
import { invisible, type CoordinationContext } from "../coordination/context.js";
import { batchScope, lockedQuote } from "../industry/access.js";
import { accessFor } from "../quote-access.js";
import { buildQuoteCsv } from "../quote-export.js";
import { volumeLimit } from "./files.js";

const maxBatches = 256;
const maxLines = 10_000;

// P2's issue() proves read, not export. P1 serializes changes to this link
// under the issue lock. No pricing role, projection of grants, or export write.
export async function quoteScope(ctx: CoordinationContext, issueId: string) {
  const [header] = await ctx.tx.select({
    id: quotes.id, companyId: quotes.companyId, issueId: quotes.issueId, createdByUserId: quotes.createdByUserId,
    version: quotes.version, status: quotes.status, finalizedAt: quotes.finalizedAt,
    createdAt: quotes.createdAt, updatedAt: quotes.updatedAt,
  }).from(quotes).where(and(eq(quotes.companyId, ctx.companyId), eq(quotes.issueId, issueId))).for("share");
  if (!header) return null;
  const access = await accessFor(ctx.tx, header, ctx.member);
  if (!access.capabilities.read || !access.capabilities.export) throw invisible();
  if (access.accessExpiresAt) ctx.validUntil(new Date(access.accessExpiresAt), true);
  const { createdByUserId: _creator, ...quote } = header;

  // P5.2 also requires the native participant ACL even for a read. Use the
  // same locked link as its dashboard, only when there is a follow-up batch.
  const scope = and(eq(batches.companyId, ctx.companyId), eq(batches.issueId, issueId), eq(batches.quoteId, quote.id));
  const [linked] = quote.status === "finalized"
    ? await ctx.tx.select({ id: batches.id }).from(batches).where(scope).limit(1) : [];
  const industry = linked ? await lockedQuote(ctx, quote.id, false) : null;
  if (industry && (industry.issueId !== issueId || industry.quoteVersion !== quote.version)) throw invisible();
  const revisions = industry ? await ctx.tx.select({
    id: batches.id, version: batches.version, quoteVersion: batches.quoteVersion, createdAt: batches.createdAt,
  }).from(batches).where(batchScope(industry)).orderBy(asc(batches.id)).limit(maxBatches + 1).for("share") : [];
  // Grant changes can advance a finalized header without changing signed lines.
  if ((linked && !revisions.length) || revisions.some((batch) => batch.quoteVersion > quote.version)) throw invisible();
  return { quote, access, revisions };
}

export type QuoteScope = NonNullable<Awaited<ReturnType<typeof quoteScope>>>;

// Free-form SKU, customer, evidence, reason and correction fields can contain
// personal data, links or credentials. Leave those CSV cells empty. Even the
// unit is a user-entered string, so only reproduce recognized literal units.
const units = new Set([
  "个", "件", "台", "套", "组", "只", "支", "片", "包", "箱", "卷", "双", "米", "千克", "公斤", "吨", "克", "升",
  "pc", "PC", "pcs", "PCS", "set", "SET", "kg", "KG", "g", "t", "m", "mm", "cm", "L", "ml",
]);
type SheetRow = Pick<QuoteLine, "id" | "lineNo" | "version" | "status" | "firstDecision" | "decision" |
  "requirement" | "unit" | "quantity">;

export function sheetLine(row: SheetRow): QuoteLine {
  if (!quoteLineStatusSchema.safeParse(row.status).success ||
      (row.decision !== null && !quoteDecisionSchema.safeParse(row.decision).success) ||
      (row.firstDecision !== null && !quoteDecisionSchema.safeParse(row.firstDecision).success) ||
      (row.requirement !== null && !quoteRequirementSchema.safeParse(row.requirement).success)) throw invisible();
  return {
    id: row.id, lineNo: row.lineNo, version: row.version, status: row.status, quantity: row.quantity,
    unit: units.has(row.unit) ? row.unit : "", firstDecision: row.firstDecision, decision: row.decision,
    requirement: row.requirement, sku: "", source: { source: "", version: "" },
    reason: null, correction: null, supplement: null, responderUserId: null, pricingValidUntil: null,
  };
}

export async function quoteSheet(ctx: CoordinationContext, scope: QuoteScope) {
  const { quote, access, revisions } = scope;
  if (revisions.length > maxBatches) throw volumeLimit();
  const rows = await ctx.tx.select({
    id: quoteLines.id, lineNo: quoteLines.lineNo, version: quoteLines.version, status: quoteLines.status,
    firstDecision: quoteLines.firstDecision, decision: quoteLines.decision, requirement: quoteLines.requirement,
    quantity: quoteLines.quantity, unit: sql<string>`case when octet_length(${quoteLines.unit}) <= 12 then ${quoteLines.unit} else '' end`,
  }).from(quoteLines).where(and(eq(quoteLines.companyId, ctx.companyId), eq(quoteLines.quoteId, quote.id)))
    .orderBy(asc(quoteLines.lineNo)).limit(maxLines + 1);
  if (rows.length > maxLines) throw volumeLimit();
  const lines = rows.map(sheetLine);
  const acceptedCount = lines.filter((line) => line.status === "accepted" || line.status === "corrected").length;
  if (quote.status === "finalized" && acceptedCount !== lines.length) throw invisible();
  const csv = buildQuoteCsv({
    ...quote, ...access, customer: "", createdAt: quote.createdAt.toISOString(), updatedAt: quote.updatedAt.toISOString(),
    finalizedAt: quote.finalizedAt?.toISOString() ?? null, finalizedByUserId: null,
    lines, lineCount: lines.length, acceptedCount,
  }, await ctx.now());

  // Read only decision events, not arbitrary line snapshots, request hashes,
  // author identities, reasons or the evidence/terms attached to a revision.
  const decisions = await ctx.tx.select({
    lineId: history.lineId, lineVersion: history.lineVersion, quoteVersion: receipts.quoteVersion,
    decision: sql<string | null>`case when ${history.snapshot}->>'decision' in ('accept','correct','return','request')
      then ${history.snapshot}->>'decision' end`, createdAt: receipts.createdAt,
  }).from(history).innerJoin(receipts, and(
    eq(receipts.companyId, history.companyId), eq(receipts.quoteId, history.quoteId), eq(receipts.id, history.receiptId),
  )).where(and(eq(history.companyId, ctx.companyId), eq(history.quoteId, quote.id), eq(receipts.action, "decide")))
    .orderBy(asc(receipts.quoteVersion), asc(history.lineId), asc(history.lineVersion)).limit(maxLines + 1);
  if (decisions.length > maxLines) throw volumeLimit();
  const byId = new Map(rows.map((line) => [line.id, line]));
  const last = new Map<string, number>();
  for (const decision of decisions) {
    const line = byId.get(decision.lineId);
    const previous = last.get(decision.lineId);
    if (!line || decision.lineVersion > line.version || decision.quoteVersion > quote.version ||
        (previous === undefined ? line.firstDecision !== decision.decision : decision.lineVersion <= previous) ||
        (decision.lineVersion === line.version && line.decision !== decision.decision) ||
        !quoteDecisionSchema.safeParse(decision.decision).success) throw invisible();
    last.set(line.id, decision.lineVersion);
  }
  // Reopening retains the first decision but clears the current one. Never
  // make a missing history row look like a new or unsigned line.
  for (const line of lines) {
    if ((line.firstDecision !== null) !== last.has(line.id) ||
        (line.decision !== null) !== (last.get(line.id) === line.version)) throw invisible();
  }
  return {
    csv, byId,
    acceptance: { ...quote, lineCount: lines.length, acceptedCount, decisions },
  };
}

export type Sheet = Awaited<ReturnType<typeof quoteSheet>>;
