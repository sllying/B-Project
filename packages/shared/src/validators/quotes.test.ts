import { describe, expect, it } from "vitest";
import { createQuoteSchema, quoteCommandSchema, quoteEvidenceSchema, quoteLineSchema } from "./quotes.js";

const id = "ab000000-0000-4000-8000-000000000001";

describe("quote contracts", () => {
  it("allows an unknown quantity but requires versioned provenance and rejects inline pricing", () => {
    const source = { source: "sheet", version: "1" };
    const line = { source, sku: "R04", quantity: null, unit: "pc" };
    const parse = (input: unknown) =>
      createQuoteSchema.safeParse({ issueId: id, customer: "Q017", lines: [input] }).success;
    expect(parse(line)).toBe(true);
    expect(parse({ ...line, quantity: 0 })).toBe(false);
    expect(parse({ ...line, source: { source: "sheet" } })).toBe(false);
    expect(parse({ ...line, source: { ...source, basis: "restricted" } })).toBe(false);
    expect(parse({ ...line, baseCents: 0 })).toBe(false);
  });

  it("preserves an optional original SKU only on a quote line source", () => {
    const source = { source: "sheet", version: "1" };
    const parse = (originalSku?: string) => createQuoteSchema.safeParse({
      issueId: id, customer: "customer",
      lines: [{ source: { ...source, originalSku }, sku: "normalized", quantity: 1, unit: "pc" }],
    });
    expect(parse(" 00-A ").data?.lines[0].source.originalSku).toBe("00-A");
    expect(parse("").success).toBe(false);
    expect(parse("a".repeat(201)).success).toBe(false);
    expect(quoteLineSchema.shape.source.parse(source)).toEqual(source);
    const imported = { ...source, originalSku: "00-A" };
    expect(quoteLineSchema.shape.source.parse(imported)).toEqual(imported);
    expect(quoteEvidenceSchema.safeParse(imported).success).toBe(false);
  });

  it("requires a named responder and treats differently cased UUIDs as one batch target", () => {
    const request = {
      lineId: id, version: 1, decision: "request", reason: "Missing model", requirement: "model", responderUserId: "u1",
    };
    const parse = (...lines: unknown[]) => quoteCommandSchema.safeParse({ action: "decide", lines }).success;
    expect(parse(request)).toBe(true);
    expect(parse({ ...request, responderUserId: undefined })).toBe(false);
    expect(parse(request, { ...request, lineId: id.toUpperCase() })).toBe(false);
  });

  it("distinguishes revocation from granting a unique set of scoped, expiring permissions", () => {
    const parse = (permissions: string[], expiresAt: string | null = "2030-01-01T00:00:00Z") =>
      quoteCommandSchema.safeParse({ action: "grant", userId: "u1", permissions, expiresAt }).success;
    expect(parse([], null)).toBe(true);
    expect(parse(["read", "price"])).toBe(true);
    expect(parse(["price"])).toBe(false);
    expect(parse(["read", "price"], null)).toBe(false);
    expect(parse(["read", "price", "price"])).toBe(false);
    expect(parse(["read", "grant"])).toBe(false);
  });
});
