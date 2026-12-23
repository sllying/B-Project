import { z } from "zod";
import {
  DECISION_MODELS, executionPreviewSchema, executionPricingSchema as pricingTerms,
  executionUnitsSchema, normalizeCents, type DecisionUsage, type ExecutionPricing,
} from "@paperclipai/shared";

// USD cents in the native numeric(24,7) ledger. Reject any implicit rounding,
// including a positive sub-unit amount that would be stored as zero.
export const executionCentsSchema = z.string()
  .regex(/^(?:0|[1-9]\d{0,16})(?:\.\d{1,7})?$/)
  .transform(normalizeCents);

const perMillion = 1_000_000n;
const tokenCount = z.number().int().nonnegative().max(2_147_483_647);

// The only approved shape for Decision is two disjoint totals. Input already
// includes any cached input. No missing item may be inferred from USD cost or
// from the non-null zero placeholders used by cost_events.
function priceTotals(rate: ExecutionPricing, input: number, output: number) {
  const numerator = BigInt(input) * BigInt(rate.inputUnitsPerMillion)
    + BigInt(output) * BigInt(rate.outputUnitsPerMillion);
  return (numerator + perMillion - 1n) / perMillion;
}

export const executionPricingSchema = pricingTerms.transform((rate, ctx) => {
  const max = priceTotals(rate, rate.maxInputTokens, rate.maxOutputTokens);
  if (!executionUnitsSchema.safeParse(max.toString()).success) {
    ctx.addIssue({ code: "custom", message: "Execution limit exceeds the wallet unit range" });
    return z.NEVER;
  }
  return rate;
});

/** Mirrors metering.finish for rebuilding a receipt. A price alone never
 * authorizes settlement. Only the locked effect can consume a reservation. */
export function priceExecutionUsage(
  pricing: unknown,
  usage: Pick<DecisionUsage, "inputTokens" | "outputTokens">,
): bigint | null {
  const result = executionPricingSchema.safeParse(pricing);
  const input = tokenCount.safeParse(usage.inputTokens);
  const output = tokenCount.safeParse(usage.outputTokens);
  if (!result.success || !input.success || !output.success
    || input.data > result.data.maxInputTokens || output.data > result.data.maxOutputTokens
    || input.data === 0) return null;
  return priceTotals(result.data, input.data, output.data);
}

const preview = executionPreviewSchema.shape;
const rateSchema = z.object({
  id: z.string().uuid(), operationId: z.string().uuid(), companyId: z.string().uuid(),
  version: preview.rateVersion, enabled: z.literal(true),
  connectionId: z.string().uuid(), grantId: z.string().uuid(),
  provider: z.enum(["openai", "openrouter"]), model: z.string(),
  recipient: preview.recipient, processingLocation: preview.processingLocation,
  validFrom: z.date(), expiresAt: z.date(), reconciliationSeconds: preview.reconciliationSeconds,
  pricing: executionPricingSchema, maxCostCents: executionCentsSchema.refine((value) => value !== "0.0000000"),
});

type Route = { companyId: string; connectionId: string; grantId: string; provider: string; model: string };

/** Pass only the latest effective version, including a possible disablement.
 * The caller binds that version, the route revision and these exact bounds to
 * the approval digest. Never retry with an older tariff on a null result. */
export function quoteExecutionRate(rate: unknown, route: Route, now: Date) {
  const parsed = rateSchema.safeParse(rate);
  if (!parsed.success) return null;
  const row = parsed.data;
  if (!(row.validFrom <= now && now < row.expiresAt)
    || row.companyId !== route.companyId || row.connectionId !== route.connectionId
    || row.grantId !== route.grantId || row.provider !== route.provider
    || row.model !== route.model || row.model !== DECISION_MODELS[row.provider].id) return null;
  const p = row.pricing;
  return {
    estimatedUnits: priceTotals(p, p.estimatedInputTokens, p.estimatedOutputTokens),
    maxUnits: priceTotals(p, p.maxInputTokens, p.maxOutputTokens),
    maxCostCents: row.maxCostCents,
  };
}
