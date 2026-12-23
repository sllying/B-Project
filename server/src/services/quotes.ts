import { and, eq } from "drizzle-orm";
import { createDb, quotes, quoteTerms, type Db } from "@paperclipai/db";
import {
  createQuoteSchema, quoteCommandSchema, quoteIdempotencyKeySchema,
  type QuoteCommand, type QuoteGrant, type QuoteWriteResult,
} from "@paperclipai/shared";
import { conflict, HttpError, unprocessable } from "../errors.js";
import {
  accessFor, activeMember, assertAccessCurrent, assertOpenIssue, checkGrantTarget, checkIssue,
  checkResponder, lockIssue, type Access, type BoardIssue, type Header, type Principal, type QuoteTx,
} from "./quote-access.js";
import { buildQuoteCsv } from "./quote-export.js";
import { assertQuotePriceCurrent, calculateQuotePrice } from "./quote-pricing.js";
import { needsPricing, withQuoteSession } from "./quote-session.js";
import {
  byId, currentPrices, insertQuote, listVisible, lookupReceipt, previousPrice, priorLotEvidence, projectQuote, readLines,
  replaceGrant, updateLines, writeExportReceipt, writeReceipt,
} from "./quote-storage.js";
import { publishQuoteChange } from "./quote-updates.js";
import {
  assertFinalizable, assertFreshLotEvidence, canCreateQuote, changeQuantity, checkReplay, commandDigest, decideLine, invisible,
  lineForChange, markPriced, matchQuoteVersion, staleVersion, supplementLine, type Line, type Member,
} from "./quote-workflow.js";

type Session = {
  tx: QuoteTx;
  member: Member;
  actor: Principal;
  pricing: boolean;
};
type Document = Session & { issue: BoardIssue; header: Header; access: Access };
type Write = QuoteWriteResult & { action: "create" | QuoteCommand["action"]; targetUserId?: string };

// Never pass the dedicated URL through to spawned adapters or tool processes.
let pricingUrl: string | undefined;
export function quoteService(db: Db) {
  if (process.env.BPROJECT_PRICING_DATABASE_URL) {
    pricingUrl = process.env.BPROJECT_PRICING_DATABASE_URL;
    delete process.env.BPROJECT_PRICING_DATABASE_URL;
  }
  let pool: Db | undefined;
  function pricingDb() {
    if (!pricingUrl) throw new HttpError(503, "核价服务暂不可用");
    return pool ??= createDb(pricingUrl, {
      maxConnections: 4, idleTimeoutSeconds: 30, connectTimeoutSeconds: 5,
      statementTimeoutMs: 15_000, applicationName: "bproject-pricing",
    });
  }

  async function run<T>(actor: Principal, operation: (session: Session) => Promise<T>): Promise<T> {
    return withQuoteSession(db, pricingDb, actor, async (tx, pricing) => {
      // Reacquire membership and repeat all native and quote checks after promotion.
      const member = await activeMember(tx, actor);
      return operation({ tx, actor, member, pricing });
    });
  }

  async function write(actor: Principal, operation: (session: Session) => Promise<Write>): Promise<QuoteWriteResult> {
    const { quote, receipt, action, targetUserId } = await run(actor, operation);
    // A company-wide activity would disclose the existence of a private quote.
    // Only signal the scoped refresh channel once the write has committed.
    if (!receipt.replayed) {
      publishQuoteChange({ companyId: actor.companyId, quoteId: quote.id, actorId: actor.userId, action, targetUserId });
    }
    return { quote, receipt };
  }

  return {
    close: async () => { await pool?.$client.end({ timeout: 5 }); },
    list: (actor: Principal, issueId?: string) =>
      run(actor, ({ tx, member }) => listVisible(tx, actor.companyId, member, issueId)),
    get: (actor: Principal, id: string) => run(actor, async (session) => {
      const doc = await lockedQuote(session, id, false);
      requirePricingConnection(doc);
      return projection(doc);
    }),
    export: (actor: Principal, id: string) => run(actor, async (session) => {
      const doc = await lockedQuote(session, id, false);
      if (!doc.access.capabilities.export) throw invisible();
      // The internal worksheet never needs restricted fields.
      const csv = buildQuoteCsv(await projection(doc, undefined, false));
      await writeExportReceipt(session.tx, doc.header, actor.userId);
      assertAccessCurrent(doc.access);
      return csv;
    }),
    create: (actor: Principal, body: unknown, key?: string) =>
      write(actor, (session) => create(session, body, key)),
    command: (actor: Principal, id: string, body: unknown, key?: string, match?: string) =>
      write(actor, (session) => command(session, id, body, key, match)),
  };
}

function requirePricingConnection(doc: Document) {
  if (doc.access.capabilities.price && !doc.pricing) throw needsPricing;
  if (doc.pricing && !doc.access.capabilities.price) throw invisible();
}

async function lockedQuote(session: Session, id: string, write: boolean): Promise<Document> {
  const { tx, actor, member } = session;
  const filter = byId(actor.companyId, id);
  const [link] = await tx.select({ issueId: quotes.issueId }).from(quotes).where(filter);
  if (!link) throw invisible();
  const issue = await lockIssue(tx, actor.companyId, member, link.issueId, write);
  const [header] = await tx.select().from(quotes)
    .where(and(filter, eq(quotes.issueId, issue.id))).for(write ? "update" : "share");
  if (!header) throw invisible();
  return { ...session, issue, header, access: await accessFor(tx, header, member) };
}

async function projection(doc: Document, lines?: Line[], includePricing = true) {
  const { tx, member, header, access } = doc;
  const result = await projectQuote(tx, header, access, lines ?? await readLines(tx, header), includePricing);
  // A project/ancestor ACL can change independently of the locked issue.
  await checkIssue(tx, doc.issue, member, false);
  assertAccessCurrent(access);
  return result;
}

function requestKey(value?: string) {
  const parsed = quoteIdempotencyKeySchema.safeParse(value);
  if (!parsed.success) throw unprocessable("请提供有效的 Idempotency-Key");
  return parsed.data;
}

async function create(session: Session, body: unknown, key?: string): Promise<Write> {
  const { tx, actor, member } = session;
  const parsed = createQuoteSchema.safeParse(body);
  if (!parsed.success) throw unprocessable("请检查工单、客户、明细及来源版本");
  const input = parsed.data;
  const issue = await lockIssue(tx, actor.companyId, member, input.issueId, true);
  if (!canCreateQuote(member, issue)) throw invisible();
  const [existing] = await tx.select().from(quotes)
    .where(and(eq(quotes.companyId, actor.companyId), eq(quotes.issueId, issue.id))).for("update");
  const access = existing && await accessFor(tx, existing, member);
  const token = requestKey(key);
  const hash = commandDigest(issue.id, null, input);
  const replay = checkReplay(await lookupReceipt(tx, actor, token), hash);
  if (existing && replay) {
    const doc = { ...session, issue, header: existing, access };
    requirePricingConnection(doc);
    return { quote: await projection(doc), receipt: replay, action: "create" };
  }
  if (existing || replay) throw conflict("该工单已关联询价");
  assertOpenIssue(issue);
  const { header, lines } = await insertQuote(tx, actor, input);
  const receipt = await writeReceipt(tx, header, actor.userId, token, hash, { action: "create" }, lines);
  const doc = { ...session, issue, header, access: await accessFor(tx, header, member) };
  return { quote: await projection(doc, lines), receipt, action: "create" };
}

async function command(
  session: Session, id: string, body: unknown, key?: string, match?: string,
): Promise<Write> {
  const doc = await lockedQuote(session, id, true);
  const { tx, actor, header, issue, access } = doc;
  // Reject known but unauthorized actions before parsing any field values.
  const action = body && typeof body === "object" && "action" in body ? body.action : null;
  if (typeof action === "string" && Object.hasOwn(access.capabilities, action) &&
    !access.capabilities[action as keyof typeof access.capabilities]) throw invisible();
  const parsed = quoteCommandSchema.safeParse(body);
  if (!parsed.success) throw unprocessable("请检查操作、明细、版本及必填字段");
  const input = parsed.data;
  if (!access.capabilities[input.action]) throw invisible();
  const token = requestKey(key);
  const expected = matchQuoteVersion(match);
  requirePricingConnection(doc);
  const hash = commandDigest(header.id, expected, input);
  const replay = checkReplay(await lookupReceipt(tx, actor, token), hash, header.version, expected);
  if (replay) return { quote: await projection(doc), receipt: replay, action: input.action };
  // Grant replacement (including revocation) remains possible after acceptance.
  if (input.action !== "grant") {
    assertOpenIssue(issue);
    if (header.status !== "open") throw conflict("已验收的询价不能修改");
  }
  const lines = await readLines(tx, header);
  const { changed, grant, responders } = await applyCommand(doc, input, lines);
  await updateLines(tx, header, changed);
  const now = new Date();
  const [updated] = await tx.update(quotes).set({
    version: expected + 1, updatedAt: now,
    ...(input.action === "finalize"
      ? { status: "finalized" as const, finalizedAt: now, finalizedByUserId: actor.userId } : {}),
  }).where(and(byId(header.companyId, header.id), eq(quotes.version, expected))).returning();
  if (!updated) throw staleVersion();
  const receipt = await writeReceipt(tx, updated, actor.userId, token, hash, input, changed, grant);
  const next = new Map(changed.map((line) => [line.id, line]));
  const result = lines.map((line) => next.get(line.id) ?? line);
  const quote = await projection({ ...doc, header: updated }, result);
  responders.forEach(assertAccessCurrent);
  if (input.action === "finalize") assertFinalizable(result, new Date());
  return { quote, receipt, action: input.action, targetUserId: grant?.userId };
}

async function applyCommand(doc: Document, input: QuoteCommand, lines: Line[]) {
  const { tx, actor, header, issue, pricing } = doc;
  const byLine = new Map(lines.map((line) => [line.id, line]));
  const changed: Line[] = [];
  let grant: QuoteGrant | undefined;
  const responders: Access[] = [];
  const now = new Date();
  switch (input.action) {
    case "price": {
      if (!pricing) throw invisible();
      const line = lineForChange(byLine, input);
      const previous = await previousPrice(tx, header, line);
      const price = calculateQuotePrice(input, line.quantity, previous, now);
      if (previous) assertFreshLotEvidence(price, await priorLotEvidence(tx, header, line));
      const updated = markPriced(line, price, now);
      await tx.insert(quoteTerms).values({
        ...price, validUntil: new Date(price.validUntil), companyId: header.companyId,
        quoteId: header.id, lineId: line.id, lineVersion: updated.version, pricedByUserId: actor.userId,
      });
      changed.push(updated);
      break;
    }
    case "decide": {
      const targets = new Set<string>();
      const prices = pricing && input.lines.some((d) => d.decision === "accept" || d.decision === "correct")
        ? await currentPrices(tx, header) : null;
      for (const decision of input.lines) {
        const line = lineForChange(byLine, decision);
        changed.push(decideLine(line, decision, now));
        if (decision.decision === "request") targets.add(decision.responderUserId);
        if (prices && (decision.decision === "accept" || decision.decision === "correct")) {
          assertQuotePriceCurrent(prices.get(line.id), line.quantity, now);
        }
      }
      for (const userId of targets) responders.push(await checkResponder(tx, issue, header, userId));
      break;
    }
    case "supplement":
      changed.push(supplementLine(lineForChange(byLine, input), input, actor.userId, now));
      break;
    case "quantity":
      changed.push(changeQuantity(lineForChange(byLine, input), input.quantity, now));
      break;
    case "grant":
      grant = {
        userId: input.userId, permissions: input.permissions,
        expiresAt: input.permissions.length ? input.expiresAt : null,
      };
      await checkGrantTarget(tx, issue, header, grant);
      await replaceGrant(tx, header, actor.userId, grant);
      break;
    case "finalize":
      assertFinalizable(lines, now);
      if (pricing) {
        const prices = await currentPrices(tx, header);
        for (const line of lines) assertQuotePriceCurrent(prices.get(line.id), line.quantity, now);
      }
      break;
  }
  return { changed, grant, responders };
}
