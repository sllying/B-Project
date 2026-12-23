import { createHash } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { issues, quoteLines, quotes } from "@paperclipai/db";
import { createQuoteSchema, type CreateQuote, type KnowledgeLine, type KnowledgeSource } from "@paperclipai/shared";
import { conflict } from "../../errors.js";
import { assertVersion, invisible } from "../coordination/context.js";
import { isInvisible, lockedQuote } from "../industry/access.js";
import { readableBoardIssues } from "../quote-access.js";
import { finalizedQuoteScope, requireFinalize, requireOwner } from "./access.js";
import type { KnowledgeContext } from "./context.js";

// Internal selectors only. Neither these values nor a raw P1 evidence label
// belongs on the board, in a receipt, or in a conflict / history response.
export type SignedSource = KnowledgeLine & { product: string; unit: string; customer: string };
type CandidateSource = KnowledgeSource & {
  companyId: string; id: string; proposerUserId: string; proposerGeneration: string;
};

export function projectSource(source: KnowledgeSource): KnowledgeSource {
  const { quoteId, lineId, lineVersion, evidenceVersionDigest, evidenceDigest } = source;
  return { quoteId, lineId, lineVersion, evidenceVersionDigest, evidenceDigest };
}

export function projectLine(source: SignedSource): KnowledgeLine {
  return { ...projectSource(source), lineNo: source.lineNo, quantity: source.quantity };
}

function digest(...parts: string[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function invalidSource() {
  return conflict("签验行或依据不完整，请核对原询价");
}

const inputLine = createQuoteSchema.shape.lines.element;
const referenceFields = {
  lineId: quoteLines.id, lineVersion: quoteLines.version, source: quoteLines.source,
};

function evidence(
  ctx: KnowledgeContext,
  row: { lineId: string; lineVersion: number; source: CreateQuote["lines"][number]["source"] },
): KnowledgeSource {
  const { lineId, lineVersion, source } = row;
  if (!inputLine.shape.source.safeParse(source).success) throw invalidSource();
  // Match the database guard byte-for-byte. The two labels are unstructured
  // P1 references: bind their original values, even when NFC-equivalent.
  const key = [ctx.companyId, ctx.quoteId, lineId, String(lineVersion), source.version];
  return {
    quoteId: ctx.quoteId, lineId, lineVersion,
    evidenceVersionDigest: digest("bproject.knowledge.evidence.version.v1", ...key),
    evidenceDigest: digest("bproject.knowledge.evidence.v1", ...key, source.source, source.originalSku ?? ""),
  };
}

function signedRows(ctx: KnowledgeContext) {
  return and(
    eq(quoteLines.companyId, ctx.companyId), eq(quoteLines.quoteId, ctx.quoteId),
    inArray(quoteLines.status, ["accepted", "corrected"]),
  );
}

async function readLines(ctx: KnowledgeContext, lineId?: string): Promise<SignedSource[]> {
  await requireFinalize(ctx);
  const [header] = await ctx.tx.select({ customer: quotes.customer }).from(quotes).where(finalizedQuoteScope(ctx));
  const parsed = createQuoteSchema.shape.customer.safeParse(header?.customer);
  if (!parsed.success) throw invalidSource();
  const customer = digest("bproject.knowledge.customer.v1", ctx.companyId, parsed.data.normalize("NFC"));
  const lines = await ctx.tx.select({
    ...referenceFields, lineNo: quoteLines.lineNo, sku: quoteLines.sku, unit: quoteLines.unit, quantity: quoteLines.quantity,
  }).from(quoteLines).where(and(signedRows(ctx), lineId === undefined ? undefined : eq(quoteLines.id, lineId)))
    .orderBy(asc(quoteLines.lineNo)).for("share");
  return lines.map((row) => {
    const sku = inputLine.shape.sku.safeParse(row.sku);
    const unit = inputLine.shape.unit.safeParse(row.unit);
    const quantity = inputLine.shape.quantity.safeParse(row.quantity);
    if (!sku.success || !unit.success || !quantity.success || quantity.data === null) throw invalidSource();
    return {
      ...evidence(ctx, row), lineNo: row.lineNo, quantity: quantity.data, customer,
      product: sku.data.normalize("NFC"), unit: unit.data.normalize("NFC"),
    };
  });
}

export async function signedSource(ctx: KnowledgeContext, lineId: string, lineVersion: number): Promise<SignedSource> {
  const [line] = await readLines(ctx, lineId);
  if (!line || line.lineId !== lineId) throw invisible();
  assertVersion(line.lineVersion, lineVersion);
  return line;
}

export async function signedSources(ctx: KnowledgeContext): Promise<SignedSource[]> {
  const lines = await readLines(ctx);
  if (!lines.length) throw invalidSource();
  return lines;
}

// Check all requested references for one locked quote together. Cross-quote
// summaries need no customer, SKU, quantity, price, corrections or history.
async function matchingSources(ctx: KnowledgeContext, rows: readonly CandidateSource[]) {
  await requireFinalize(ctx);
  const ids = [...new Set(rows.map((row) => row.lineId))];
  const lines = await ctx.tx.select(referenceFields).from(quoteLines)
    .where(and(signedRows(ctx), inArray(quoteLines.id, ids))).orderBy(asc(quoteLines.lineNo)).for("share");
  const current = new Map(lines.map((line) => [line.lineId, evidence(ctx, line)]));
  const result = new Map<string, KnowledgeSource>();
  for (const row of rows) {
    const source = current.get(row.lineId);
    if (source && source.lineVersion === row.lineVersion && source.evidenceVersionDigest === row.evidenceVersionDigest &&
      source.evidenceDigest === row.evidenceDigest) result.set(row.id, source);
  }
  return result;
}

// Projection of RLS-visible candidates only. Never use this map to prefilter
// the approved graph for rule resolution. An inaccessible version can still
// change the result, but cannot supply an evidence link or replacement target.
export async function visibleSources(ctx: KnowledgeContext, rows: readonly CandidateSource[]) {
  const groups = new Map<string, CandidateSource[]>();
  for (const row of rows) {
    if (row.companyId !== ctx.companyId) continue;
    if (ctx.role !== "owner" && (row.quoteId !== ctx.quoteId ||
      row.proposerUserId !== ctx.userId || row.proposerGeneration !== ctx.generation)) continue;
    const group = groups.get(row.quoteId) ?? [];
    group.push(row);
    groups.set(row.quoteId, group);
  }

  const local = groups.get(ctx.quoteId);
  const result = local ? await matchingSources(ctx, local) : new Map<string, KnowledgeSource>();
  groups.delete(ctx.quoteId);
  if (!groups.size) return result;
  requireOwner(ctx);
  // The target Issue is already locked. Even a sorted pass can invert P2's
  // lock order, including across the board and history passes. Pin just this
  // visible source NOWAIT before lockedQuote repeats the native checks on the
  // same immutable Issue binding. Contention must abort the whole projection.
  const readable = await readableBoardIssues(ctx.tx, ctx.companyId, ctx.member);
  for (const [quoteId, group] of groups) {
    const [link] = await ctx.tx.select({ issueId: issues.id }).from(issues)
      .innerJoin(quotes, and(eq(quotes.companyId, issues.companyId), eq(quotes.issueId, issues.id)))
      .where(and(readable, eq(quotes.id, quoteId), eq(quotes.status, "finalized"),
        sql`knowledge.source_visible(${quotes.companyId}, ${quotes.id})`))
      .for("share", { of: issues, noWait: true });
    if (!link) continue;
    const probe = ctx.fork();
    try {
      const quote = await lockedQuote(probe, quoteId, false);
      if (quote.issueId !== link.issueId) throw invisible();
      const matches = await matchingSources(quote, group);
      if (!matches.size) continue;
      probe.accept();
      for (const [id, source] of matches) result.set(id, source);
    } catch (error) {
      if (!isInvisible(error)) throw error;
    }
  }
  return result;
}
