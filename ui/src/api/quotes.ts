import {
  quoteSchema, quoteSummarySchema, quoteWriteResultSchema,
  type CreateQuote, type Quote, type QuoteCommand, type QuoteSummary, type QuoteWriteResult,
} from "@paperclipai/shared";
import { api, ApiError, requestResponse } from "./client";

const path = (companyId: string) => `/companies/${encodeURIComponent(companyId)}/quotes`;

function checkScope(quote: Quote, companyId: string, quoteId?: string) {
  if (quote.accessExpiresAt && Date.parse(quote.accessExpiresAt) <= Date.now()) {
    throw new ApiError("授权已到期", 403, null);
  }
  if (quote.companyId !== companyId || (quoteId && quote.id !== quoteId) || !quote.capabilities.read
    || (!quote.capabilities.grant && quote.grants?.length)
    || (!quote.capabilities.price && quote.lines.some(line => line.pricing != null))) {
    throw new Error("询价单权限或范围不匹配");
  }
  return quote;
}

export const quotesApi = {
  async list(companyId: string, issueId: string | undefined, signal: AbortSignal): Promise<QuoteSummary[]> {
    const url = path(companyId) + (issueId ? `?issueId=${encodeURIComponent(issueId)}` : "");
    const result = quoteSummarySchema.array().safeParse(await api.get(url, { signal, cache: "no-store", fresh: true }));
    if (!result.success) throw new Error("询价单列表格式不符");
    const rows = result.data;
    if (rows.some(row => row.companyId !== companyId || (issueId && row.issueId !== issueId))) {
      throw new Error("询价单范围不匹配");
    }
    return rows;
  },

  async get(companyId: string, quoteId: string, signal: AbortSignal): Promise<Quote> {
    const quote = await api.get(`${path(companyId)}/${encodeURIComponent(quoteId)}`, { signal, cache: "no-store", fresh: true });
    const parsed = quoteSchema.safeParse(quote);
    if (!parsed.success) throw new Error("询价单格式不符");
    return checkScope(parsed.data, companyId, quoteId);
  },

  async create(companyId: string, body: CreateQuote, key: string, signal: AbortSignal): Promise<QuoteWriteResult> {
    const parsed = quoteWriteResultSchema.safeParse(await api.post(path(companyId), body, {
      signal, headers: { "Idempotency-Key": key },
    }));
    if (!parsed.success) throw new Error("询价回执格式不符");
    const result = parsed.data;
    checkScope(result.quote, companyId);
    if (result.quote.issueId !== body.issueId) throw new Error("关联任务不匹配");
    return result;
  },

  async command(quote: Quote, body: QuoteCommand, key: string, signal: AbortSignal): Promise<QuoteWriteResult> {
    const url = `${path(quote.companyId)}/${encodeURIComponent(quote.id)}/commands`;
    const parsed = quoteWriteResultSchema.safeParse(await api.post(url, body, {
      signal, headers: { "Idempotency-Key": key, "If-Match": `"${quote.version}"` },
    }));
    if (!parsed.success) throw new Error("询价回执格式不符");
    const result = parsed.data;
    checkScope(result.quote, quote.companyId, quote.id);
    return result;
  },

  async export(companyId: string, quoteId: string, signal: AbortSignal): Promise<Blob> {
    const response = await requestResponse(`${path(companyId)}/${encodeURIComponent(quoteId)}/export`, {
      signal, cache: "no-store", headers: { Accept: "text/csv" },
    });
    if (!response.headers.get("content-type")?.toLowerCase().startsWith("text/csv")) {
      throw new Error("文件格式不符");
    }
    return response.blob();
  },
};
