import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import {
  authUsers, companyMemberships, issues, quoteCommandReceipts, quoteGrants, quoteLineHistory, quoteLines, quotes, quoteTerms,
} from "@paperclipai/db";
import type { CreateQuote, Quote, QuoteCommand, QuoteGrant, QuotePricing, QuoteSummary } from "@paperclipai/shared";
import { issuePrivacyMode } from "./authorization.js";
import {
  activeHumanMembership, assertAccessCurrent, checkIssue, currentAuthority, currentGrant, grantFields, grantForUser,
  issueFields, projectGrant, readableBoardIssues,
  type Access, type Header, type Principal, type QuoteTx,
} from "./quote-access.js";
import { commandDigest, invisible, publicLine, quoteAccess, signed, staleVersion, type Line, type Member } from "./quote-workflow.js";

export function byId(companyId: string, id: string) {
  return and(eq(quotes.companyId, companyId), eq(quotes.id, id));
}

function forHeader(table: typeof quoteLines | typeof quoteGrants | typeof quoteTerms, header: Header) {
  return and(eq(table.companyId, header.companyId), eq(table.quoteId, header.id));
}

function summary(header: Header, lineCount: number, acceptedCount: number): QuoteSummary {
  return {
    id: header.id, companyId: header.companyId, issueId: header.issueId, customer: header.customer,
    status: header.status, version: header.version, lineCount, acceptedCount,
    createdAt: header.createdAt.toISOString(), updatedAt: header.updatedAt.toISOString(),
  };
}

export async function listVisible(tx: QuoteTx, companyId: string, member: Member, issueId?: string) {
  const rows = await tx.select({
    header: quotes, grant: grantFields, issue: issueFields,
    lineCount: sql<number>`count(*)::int`,
    acceptedCount: sql<number>`(count(*) filter (where ${quoteLines.status} in ('accepted','corrected')))::int`,
  }).from(quotes)
    .innerJoin(issues, and(eq(issues.companyId, quotes.companyId), eq(issues.id, quotes.issueId)))
    .innerJoin(quoteLines, and(eq(quoteLines.companyId, quotes.companyId), eq(quoteLines.quoteId, quotes.id)))
    .leftJoin(quoteGrants, grantForUser(member))
    .where(and(
      eq(quotes.companyId, companyId), issueId ? eq(quotes.issueId, issueId) : undefined,
      await readableBoardIssues(tx, companyId, member),
      currentAuthority(tx, member),
    ))
    .groupBy(quotes.companyId, quotes.id, issues.id, quoteGrants.companyId, quoteGrants.quoteId, quoteGrants.userId)
    .orderBy(desc(quotes.updatedAt), asc(quotes.id));
  const visible: QuoteSummary[] = [];
  for (const { header, grant, issue, lineCount, acceptedCount } of rows) {
    // In enforce mode the native query already applied the full board ACL.
    if (issuePrivacyMode() !== "enforce") {
      try { await checkIssue(tx, issue, member, false); }
      catch (error) {
        if (error instanceof Error && "status" in error && error.status === 404) continue;
        throw error;
      }
    }
    const access = quoteAccess(member, header.createdByUserId, grant ? projectGrant(grant) : undefined, new Date());
    if (access.capabilities.read) visible.push(summary(header, lineCount, acceptedCount));
  }
  return visible;
}

export async function readLines(tx: QuoteTx, header: Header) {
  return tx.select().from(quoteLines).where(forHeader(quoteLines, header)).orderBy(asc(quoteLines.lineNo));
}

function protectedPrice(row: typeof quoteTerms.$inferSelect): QuotePricing {
  return {
    quantity: row.quantity, minimumQuantity: row.minimumQuantity, baseCents: row.baseCents,
    packagingCents: row.packagingCents, freightCents: row.freightCents, previousUnitCents: row.previousUnitCents,
    landedUnitCents: row.landedUnitCents, basis: row.basis, comparable: row.comparable,
    evidence: row.evidence, tierEvidence: row.tierEvidence, freightEvidence: row.freightEvidence,
    validUntil: row.validUntil.toISOString(),
  };
}

export async function previousPrice(tx: QuoteTx, header: Header, line: Line) {
  const [last] = await tx.select().from(quoteTerms)
    .where(and(forHeader(quoteTerms, header), eq(quoteTerms.lineId, line.id)))
    .orderBy(desc(quoteTerms.lineVersion)).limit(1);
  return last ? protectedPrice(last) : null;
}

// Batch identity follows the last quantity command, even when the quantity
// changed back before anyone priced the intermediate demand.
export async function priorLotEvidence(tx: QuoteTx, header: Header, line: Line) {
  const boundary = tx.select({ version: sql<number>`max(${quoteLineHistory.lineVersion})` })
    .from(quoteLineHistory)
    .innerJoin(quoteCommandReceipts, and(
      eq(quoteCommandReceipts.companyId, quoteLineHistory.companyId),
      eq(quoteCommandReceipts.quoteId, quoteLineHistory.quoteId),
      eq(quoteCommandReceipts.id, quoteLineHistory.receiptId),
    ))
    .where(and(
      eq(quoteLineHistory.companyId, header.companyId), eq(quoteLineHistory.quoteId, header.id),
      eq(quoteLineHistory.lineId, line.id), eq(quoteCommandReceipts.action, "quantity"),
    ));
  return tx.select({ tierEvidence: quoteTerms.tierEvidence, freightEvidence: quoteTerms.freightEvidence })
    .from(quoteTerms).where(and(
      forHeader(quoteTerms, header), eq(quoteTerms.lineId, line.id),
      sql`${quoteTerms.lineVersion} < (${boundary})`,
    ));
}

export async function currentPrices(tx: QuoteTx, header: Header) {
  const rows = await tx.select({ price: quoteTerms }).from(quoteTerms)
    .innerJoin(quoteLines, and(
      eq(quoteLines.companyId, quoteTerms.companyId), eq(quoteLines.quoteId, quoteTerms.quoteId),
      eq(quoteLines.id, quoteTerms.lineId), eq(quoteLines.pricingVersion, quoteTerms.lineVersion),
    )).where(forHeader(quoteTerms, header));
  return new Map(rows.map(({ price }) => [price.lineId, protectedPrice(price)]));
}

export async function projectQuote(
  tx: QuoteTx, header: Header, access: Access, lines: Line[], includePricing: boolean,
): Promise<Quote> {
  const showPrices = includePricing && access.capabilities.price;
  const prices = showPrices && lines.some((line) => line.pricingVersion !== null)
    ? await currentPrices(tx, header) : null;
  const grants = access.capabilities.grant
    ? await tx.select({ grant: grantFields }).from(quoteGrants).innerJoin(companyMemberships, and(
      eq(companyMemberships.companyId, quoteGrants.companyId), eq(companyMemberships.principalId, quoteGrants.userId),
      activeHumanMembership(), currentGrant(),
    )).innerJoin(authUsers, eq(authUsers.id, companyMemberships.principalId))
      .where(forHeader(quoteGrants, header)).orderBy(asc(quoteGrants.userId))
    : undefined;
  const projected = lines.map((line) => {
    const ordinary = publicLine(line);
    if (!showPrices) return ordinary;
    const pricing = prices?.get(line.id) ?? null;
    if (line.pricingVersion !== null && !pricing) throw invisible();
    return { ...ordinary, pricing };
  });
  assertAccessCurrent(access);
  return {
    ...summary(header, lines.length, lines.filter(signed).length), ...access, lines: projected,
    finalizedAt: header.finalizedAt?.toISOString() ?? null, finalizedByUserId: header.finalizedByUserId,
    ...(grants ? { grants: grants.map(({ grant }) => projectGrant(grant)) } : {}),
  };
}

export async function lookupReceipt(tx: QuoteTx, actor: Principal, key: string) {
  // IDs are shared across all this actor's quotes. Serialize a cross-quote
  // collision as well as retries already serialized by the issue lock.
  const keyScope = JSON.stringify([actor.companyId, actor.userId, key]);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${keyScope}, 0))`);
  const [row] = await tx.select().from(quoteCommandReceipts).where(and(
    eq(quoteCommandReceipts.companyId, actor.companyId), eq(quoteCommandReceipts.actorUserId, actor.userId),
    eq(quoteCommandReceipts.idempotencyKey, key),
  ));
  return row;
}

const batchSize = 400;
export async function insertQuote(tx: QuoteTx, actor: Principal, input: CreateQuote) {
  const [header] = await tx.insert(quotes).values({
    companyId: actor.companyId, issueId: input.issueId, customer: input.customer, createdByUserId: actor.userId,
    createdAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()`,
  }).returning();
  const lines: Line[] = [];
  for (let i = 0; i < input.lines.length; i += batchSize) {
    const values = input.lines.slice(i, i + batchSize).map((line, j) => ({
      ...line, companyId: actor.companyId, quoteId: header.id, lineNo: i + j + 1,
    }));
    lines.push(...await tx.insert(quoteLines).values(values).returning());
  }
  return { header, lines: lines.sort((a, b) => a.lineNo - b.lineNo) };
}

export function writeExportReceipt(tx: QuoteTx, header: Header, userId: string) {
  // The slash reserves this key space for downloads. Never hash the worksheet or its prices.
  const command = { action: "export" } as const;
  const hash = commandDigest(header.id, header.version, command);
  return writeReceipt(tx, header, userId, `export/${randomUUID()}`, hash, command, []);
}

export async function writeReceipt(
  tx: QuoteTx, header: Header, userId: string, key: string, hash: string,
  command: QuoteCommand | { action: "create" | "export" }, changed: Line[], grant?: QuoteGrant,
) {
  const id = randomUUID();
  await tx.insert(quoteCommandReceipts).values({
    companyId: header.companyId, quoteId: header.id, id, action: command.action,
    actorUserId: userId, idempotencyKey: key, requestHash: hash, quoteVersion: header.version, grant,
  });
  for (let i = 0; i < changed.length; i += batchSize) {
    await tx.insert(quoteLineHistory).values(changed.slice(i, i + batchSize).map((line) => ({
      companyId: header.companyId, quoteId: header.id, lineId: line.id, lineVersion: line.version,
      receiptId: id, snapshot: publicLine(line),
      evidence: command.action === "quantity" || command.action === "supplement" ? command.evidence : null,
      reason: command.action === "quantity" ? command.reason : line.reason,
    })));
  }
  return { id, version: header.version, replayed: false };
}

export async function replaceGrant(tx: QuoteTx, header: Header, userId: string, grant: QuoteGrant) {
  const values = {
    permissions: grant.permissions, expiresAt: grant.expiresAt ? new Date(grant.expiresAt) : null,
    grantedByUserId: userId, updatedAt: sql`clock_timestamp()`,
  };
  await tx.insert(quoteGrants).values({
    companyId: header.companyId, quoteId: header.id, userId: grant.userId, ...values,
  }).onConflictDoUpdate({
    target: [quoteGrants.companyId, quoteGrants.quoteId, quoteGrants.userId], set: values,
  });
}

// Decisions can cover the entire sheet. Keep the write bounded in SQL parameters
// and round trips, with the old line revision in the UPDATE predicate too.
export async function updateLines(tx: QuoteTx, header: Header, changed: Line[]) {
  for (let i = 0; i < changed.length; i += batchSize) {
    const batch = changed.slice(i, i + batchSize);
    const data = batch.map((line) => ({
      ...publicLine(line), pricingVersion: line.pricingVersion,
    }));
    const rows = await tx.execute(sql`
      update ${quoteLines} as l set
        version = v.version, status = v.status, quantity = v.quantity,
        first_decision = v."firstDecision", decision = v.decision, reason = v.reason,
        correction = v.correction, requirement = v.requirement, responder_user_id = v."responderUserId",
        supplement = v.supplement, pricing_version = v."pricingVersion",
        pricing_valid_until = v."pricingValidUntil", updated_at = clock_timestamp()
      from jsonb_to_recordset(${JSON.stringify(data)}::text::jsonb) as v(
        id uuid, version integer, status text, quantity integer, "firstDecision" text, decision text,
        reason text, correction text, requirement text, "responderUserId" text, supplement jsonb,
        "pricingVersion" integer, "pricingValidUntil" timestamptz)
      where l.company_id = ${header.companyId} and l.quote_id = ${header.id}
        and l.id = v.id and l.version = v.version - 1
      returning l.id`);
    if (rows.length !== batch.length) throw staleVersion();
  }
}
