import { z } from "zod";

const id = z.string().uuid();
const label = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\u0000-\u001f\u007f]+$/u);
const userId = label(255);
const version = z.number().int().positive().max(2147483647);
const quantity = z.number().int().positive().max(2147483647);
const timestamp = z.string().datetime({ offset: true });
const cents = z.number().int().nonnegative().max(1_000_000_000_000);

export const quoteEvidenceSchema = z.strictObject({ source: label(500), version: label(120) });
export const quoteDecisionSchema = z.enum(["accept", "correct", "return", "request"]);
export const quoteRequirementSchema = z.enum(["model", "quantity", "document"]);
export const quoteLineStatusSchema = z.enum(["pending", "priced", "accepted", "corrected", "returned", "requested"]);
export const quotePermissionSchema = z.enum(["read", "price", "decide", "supplement", "quantity", "export", "finalize"]);
export const quoteListQuerySchema = z.strictObject({ issueId: id.optional() });
export const quoteIdempotencyKeySchema = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);

const inputLine = z.strictObject({
  source: quoteEvidenceSchema.extend({ originalSku: label(200).optional() }),
  sku: label(200),
  quantity: quantity.nullable(),
  unit: label(40),
});

export const createQuoteSchema = z.strictObject({
  issueId: id,
  customer: label(200),
  lines: z.array(inputLine).min(1),
});

// CNY fen. Freight is for this exact lot. All inputs and derived amounts stay restricted.
const terms = z.strictObject({
  quantity,
  minimumQuantity: quantity,
  tierEvidence: quoteEvidenceSchema,
  freightEvidence: quoteEvidenceSchema,
  validUntil: timestamp,
  comparable: z.boolean(),
  baseCents: cents.positive(),
  packagingCents: cents,
  freightCents: cents,
  previousUnitCents: cents.nullable(),
  basis: label(1000),
  evidence: quoteEvidenceSchema,
});
const lineRef = { lineId: id, version };
const decision = z.discriminatedUnion("decision", [
  z.strictObject({ ...lineRef, decision: z.literal("accept") }),
  z.strictObject({ ...lineRef, decision: z.literal("correct"), reason: label(500), correction: label(500) }),
  z.strictObject({ ...lineRef, decision: z.literal("return"), reason: label(500) }),
  z.strictObject({
    ...lineRef,
    decision: z.literal("request"),
    reason: label(500),
    requirement: quoteRequirementSchema,
    responderUserId: userId,
  }),
]);

export const quoteCommandSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("price"), ...lineRef, ...terms.shape }),
  z.strictObject({
    action: z.literal("decide"),
    lines: z.array(decision).min(1).refine(
      (lines) => new Set(lines.map((line) => line.lineId.toLowerCase())).size === lines.length,
      "Each line can be decided only once per command",
    ),
  }),
  z.strictObject({ action: z.literal("supplement"), ...lineRef, value: label(500), evidence: quoteEvidenceSchema }),
  z.strictObject({ action: z.literal("quantity"), ...lineRef, quantity, reason: label(500), evidence: quoteEvidenceSchema }),
  // Replace the target's full grant. An empty set revokes it. Only an owner can grant.
  z.strictObject({
    action: z.literal("grant"),
    userId,
    permissions: z.array(quotePermissionSchema).refine(
      (p) => p.length === 0 || (p.includes("read") && new Set(p).size === p.length),
    ),
    expiresAt: timestamp.nullable(),
  }).refine((g) => g.permissions.length === 0 || g.expiresAt !== null),
  z.strictObject({ action: z.literal("finalize") }),
]);

export const quotePricingSchema = terms.extend({
  landedUnitCents: z.number().int().nonnegative(),
});
export const quoteLineSchema = inputLine.extend({
  id,
  lineNo: version,
  version,
  status: quoteLineStatusSchema,
  firstDecision: quoteDecisionSchema.nullable(),
  decision: quoteDecisionSchema.nullable(),
  reason: label(500).nullable(),
  correction: label(500).nullable(),
  requirement: quoteRequirementSchema.nullable(),
  responderUserId: userId.nullable(),
  supplement: z.strictObject({ value: label(500), evidence: quoteEvidenceSchema }).nullable(),
  pricingValidUntil: timestamp.nullable(),
  pricing: quotePricingSchema.nullable().optional(),
});

export const quoteCapabilitiesSchema = z.strictObject({
  read: z.boolean(),
  price: z.boolean(),
  decide: z.boolean(),
  supplement: z.boolean(),
  quantity: z.boolean(),
  export: z.boolean(),
  finalize: z.boolean(),
  grant: z.boolean(),
});
export const quoteGrantSchema = z.strictObject({
  userId,
  permissions: z.array(quotePermissionSchema),
  expiresAt: timestamp.nullable(),
});
export const quoteSummarySchema = z.strictObject({
  id,
  companyId: id,
  issueId: id,
  customer: label(200),
  status: z.enum(["open", "finalized"]),
  version,
  lineCount: version,
  acceptedCount: z.number().int().nonnegative(),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export const quoteSchema = quoteSummarySchema.extend({
  lines: z.array(quoteLineSchema),
  capabilities: quoteCapabilitiesSchema,
  accessExpiresAt: timestamp.nullable(),
  grants: z.array(quoteGrantSchema).optional(),
  finalizedAt: timestamp.nullable(),
  finalizedByUserId: userId.nullable(),
});
export const quoteWriteResultSchema = z.strictObject({
  quote: quoteSchema,
  receipt: z.strictObject({ id, version, replayed: z.boolean() }),
});

export type QuoteEvidence = z.infer<typeof quoteEvidenceSchema>;
export type QuoteDecision = z.infer<typeof quoteDecisionSchema>;
export type QuoteRequirement = z.infer<typeof quoteRequirementSchema>;
export type QuoteLineStatus = z.infer<typeof quoteLineStatusSchema>;
export type QuotePermission = z.infer<typeof quotePermissionSchema>;
export type CreateQuote = z.infer<typeof createQuoteSchema>;
export type QuoteCommand = z.infer<typeof quoteCommandSchema>;
export type QuotePricing = z.infer<typeof quotePricingSchema>;
export type QuoteLine = z.infer<typeof quoteLineSchema>;
export type QuoteCapabilities = z.infer<typeof quoteCapabilitiesSchema>;
export type QuoteGrant = z.infer<typeof quoteGrantSchema>;
export type QuoteSummary = z.infer<typeof quoteSummarySchema>;
export type Quote = z.infer<typeof quoteSchema>;
export type QuoteWriteResult = z.infer<typeof quoteWriteResultSchema>;
