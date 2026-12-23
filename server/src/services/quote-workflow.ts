import { createHash } from "node:crypto";
import type { quoteLines } from "@paperclipai/db";
import type {
  CreateQuote, QuoteCapabilities, QuoteCommand, QuoteEvidence, QuoteGrant, QuoteLine, QuotePricing,
} from "@paperclipai/shared";
import { conflict, HttpError, notFound, unprocessable } from "../errors.js";

export type Line = typeof quoteLines.$inferSelect;
export type Decision = Extract<QuoteCommand, { action: "decide" }>["lines"][number];
export type Member = { userId: string; role: string };

export function invisible() {
  return notFound("询价不存在或无权访问");
}

export function canCreateQuote(
  member: Member,
  issue: { responsibleUserId: string | null; assigneeUserId: string | null; createdByUserId: string | null },
) {
  return member.role === "owner" || (member.role === "operator" &&
    (issue.responsibleUserId ?? issue.assigneeUserId ?? issue.createdByUserId) === member.userId);
}

export function quoteAccess(
  member: Member, creator: string, grant: QuoteGrant | undefined, now: Date,
): { capabilities: QuoteCapabilities; accessExpiresAt: string | null } {
  const owner = member.role === "owner";
  const active = !owner && grant?.userId === member.userId && grant.expiresAt &&
    Date.parse(grant.expiresAt) > now.getTime() && grant.permissions.includes("read");
  const permissions = active ? grant.permissions : [];
  const writer = member.role === "operator" || member.role === "admin";
  return {
    accessExpiresAt: active ? grant.expiresAt : null,
    capabilities: {
      read: owner || (!grant && member.userId === creator) || !!active,
      price: owner || (writer && permissions.includes("price")),
      decide: owner || (writer && permissions.includes("decide")),
      quantity: owner || (writer && permissions.includes("quantity")),
      supplement: owner || (writer && permissions.includes("supplement")),
      finalize: owner || (writer && permissions.includes("finalize")),
      export: owner || (writer && permissions.includes("export")),
      grant: owner,
    },
  };
}

export function matchQuoteVersion(header: string | undefined) {
  const match = /^"([1-9]\d{0,9})"$/.exec(header ?? "");
  const version = Number(match?.[1]);
  if (!match || version > 2147483647) throw unprocessable("请提供当前询价版本 If-Match");
  return version;
}

// Inputs have been normalized by the strict shared schemas, including object key order.
export function commandDigest(target: string, version: number | null, input: CreateQuote | QuoteCommand | { action: "export" }) {
  return createHash("sha256").update(JSON.stringify([target, version, input])).digest("hex");
}

export function checkReplay(
  receipt: { requestHash: string; id: string; quoteVersion: number } | undefined, hash: string,
  current?: number, expected?: number,
) {
  if (receipt) {
    if (receipt.requestHash !== hash) throw conflict("该幂等键已用于其他请求");
    return { id: receipt.id, version: receipt.quoteVersion, replayed: true };
  }
  if (current !== expected) throw staleVersion();
  return null;
}

export function staleVersion() {
  return new HttpError(412, "询价或明细版本已更新，请刷新后重试");
}

export function lineForChange(lines: Map<string, Line>, ref: { lineId: string; version: number }) {
  const line = lines.get(ref.lineId.toLowerCase());
  if (!line) throw unprocessable("询价明细不完整");
  if (line.version !== ref.version) throw staleVersion();
  return line;
}

export function signed(line: Line) {
  return line.status === "accepted" || line.status === "corrected";
}

function currentPrice(line: Line, now: Date) {
  return line.quantity !== null && line.pricingVersion !== null && line.pricingVersion > 0 &&
    line.pricingVersion <= line.version && !!line.pricingValidUntil && line.pricingValidUntil > now;
}

export function assertFinalizable(lines: Line[], now: Date) {
  if (!lines.length || !lines.every((line, i) => line.lineNo === i + 1 &&
    ((line.status === "accepted" && line.decision === "accept") ||
      (line.status === "corrected" && line.decision === "correct" && !!line.correction && !!line.reason)) &&
    line.firstDecision && currentPrice(line, now))) {
    throw conflict("仍有未签收、缺失或核价已失效的明细");
  }
}

function reopen(line: Line, now: Date): Line {
  return {
    ...line, version: line.version + 1, updatedAt: now, status: "pending",
    pricingVersion: null, pricingValidUntil: null, decision: null, reason: null, correction: null,
    requirement: null, responderUserId: null,
  };
}

export function markPriced(line: Line, price: QuotePricing, now: Date): Line {
  if (line.status === "requested" || (signed(line) && currentPrice(line, now))) {
    throw conflict("待补件或已签收的明细不能直接核价");
  }
  if (price.quantity !== line.quantity) throw unprocessable("核价数量与需求不符");
  return {
    ...reopen(line, now), status: "priced", pricingVersion: line.version + 1,
    pricingValidUntil: new Date(price.validUntil),
  };
}

type LotEvidence = Pick<QuotePricing, "tierEvidence" | "freightEvidence">;

export function assertFreshLotEvidence(price: LotEvidence, priorLots: LotEvidence[]) {
  const normalize = (value: string) => value.normalize("NFKC").replace(/\p{Cf}/gu, "").trim();
  const key = (ref: QuoteEvidence) => JSON.stringify([normalize(ref.source), normalize(ref.version)]);
  const next = new Set([key(price.tierEvidence), key(price.freightEvidence)]);
  if (priorLots.some((lot) => next.has(key(lot.tierEvidence)) || next.has(key(lot.freightEvidence)))) {
    throw unprocessable("改量后须提供该批次的新阶梯价和整票运费依据");
  }
}

export function decideLine(line: Line, input: Decision, now: Date): Line {
  if (signed(line) || (line.status === "requested" && input.decision !== "request")) {
    throw conflict("该明细当前不能签收或退回");
  }
  const base = {
    ...line, version: line.version + 1, updatedAt: now, firstDecision: line.firstDecision ?? input.decision,
    decision: input.decision, reason: "reason" in input ? input.reason : null,
    correction: input.decision === "correct" ? input.correction : null,
  };
  if (input.decision === "request" || input.decision === "return") {
    return {
      ...base, status: input.decision === "request" ? "requested" : "returned",
      requirement: input.decision === "request" ? input.requirement : null,
      responderUserId: input.decision === "request" ? input.responderUserId : null,
      pricingVersion: null, pricingValidUntil: null,
    };
  }
  if (line.status !== "priced" || !currentPrice(line, now)) throw conflict("需先完成有效核价");
  return { ...base, status: input.decision === "accept" ? "accepted" : "corrected" };
}

function substantive(value: string) {
  const normalized = value.normalize("NFKC").replace(/[\p{P}\p{Z}\p{Cf}\s]/gu, "").toLowerCase();
  return /[\p{L}\p{N}]/u.test(normalized) &&
    !/^(?:已?收到[了啦]?|好的?|知道了?|明白[了啦]?|确认|谢谢|待补[件充]?|待定|不详|未知|无|暂无|是|否|ok(?:ay)?|ack|received|noted|na|tbd|unknown)$/.test(normalized);
}

export function supplementLine(
  line: Line, input: Extract<QuoteCommand, { action: "supplement" }>, userId: string, now: Date,
): Line {
  if (line.status !== "requested" || !line.requirement) throw conflict("该补件问题已失效");
  if (line.responderUserId !== userId) throw invisible();
  const { value, evidence } = input;
  if (![value, evidence.source, evidence.version].every(substantive) ||
    (line.requirement === "quantity" && (!/^[1-9]\d{0,9}$/.test(value) || Number(value) > 2147483647)) ||
    (line.requirement === "model" && !/[a-z\d]/i.test(value.normalize("NFKC")))) {
    throw unprocessable("请提供问题要求的有效资料与证据版本");
  }
  // An answer is evidence, never authority to edit an existing order quantity.
  return { ...reopen(line, now), supplement: { value, evidence } };
}

export function changeQuantity(line: Line, quantity: number, now: Date): Line {
  if (line.status === "requested") throw conflict("请先完成指定补件");
  if (line.quantity === quantity) throw unprocessable("数量未变更");
  return { ...reopen(line, now), quantity };
}

// The history snapshot and all ordinary views use the same explicit allowlist.
export function publicLine(line: Line): Omit<QuoteLine, "pricing"> {
  return {
    id: line.id, lineNo: line.lineNo, version: line.version, source: line.source,
    sku: line.sku, quantity: line.quantity, unit: line.unit, status: line.status,
    firstDecision: line.firstDecision, decision: line.decision, reason: line.reason,
    correction: line.correction, requirement: line.requirement, responderUserId: line.responderUserId,
    supplement: line.supplement, pricingValidUntil: line.pricingValidUntil?.toISOString() ?? null,
  };
}

export function isQuoteIssueGuard(error: unknown) {
  for (let depth = 0; error && typeof error === "object" && depth < 6; depth++) {
    const pg = error as { code?: string; constraint_name?: string; constraint?: string; cause?: unknown };
    if (pg.code === "23514" && (pg.constraint_name ?? pg.constraint) === "quote_issue_guard") return true;
    error = pg.cause;
  }
  return false;
}
