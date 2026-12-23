import { quotePricingSchema, type QuoteCommand, type QuotePricing } from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { assertFreshLotEvidence } from "./quote-workflow.js";

type PriceInput = Omit<Extract<QuoteCommand, { action: "price" }>, "action" | "lineId" | "version">;

// Project only restricted terms, even when passed a whole command or a stored price.
const termsSchema = quotePricingSchema.omit({ landedUnitCents: true }).strip();

function hasReferenceText(value: string) {
  return /[\p{L}\p{N}]/u.test(value);
}

/** Call after price authorization, with the locked line quantity and its last
 * restricted revision, including when a quantity change cleared the public link. */
export function calculateQuotePrice(
  input: PriceInput,
  quantity: number | null,
  previous: QuotePricing | null = null,
  now: Date = new Date(),
): QuotePricing {
  const parsed = termsSchema.safeParse(input);
  if (!parsed.success) throw unprocessable("请检查核价金额、数量、有效期和凭据。");
  const terms = parsed.data;
  if (quantity === null || terms.quantity !== quantity || quantity < terms.minimumQuantity) {
    throw unprocessable("请按当前需求数量核价，并确认达到起订量。");
  }
  if (!(Date.parse(terms.validUntil) > now.getTime())) {
    throw unprocessable("请提供有效期内的报价。");
  }
  const references = [terms.evidence, terms.tierEvidence, terms.freightEvidence];
  if (
    !terms.comparable || !hasReferenceText(terms.basis) ||
    references.some((ref) => !hasReferenceText(ref.source) || !hasReferenceText(ref.version))
  ) {
    throw unprocessable("请确认同款、可供、可比，并补齐核价口径和凭据版本。");
  }

  if (previous && previous.quantity !== quantity) assertFreshLotEvidence(terms, [previous]);

  // Inputs are whole fen. Round the lot's freight share once, half up, to a
  // whole fen per unit. The original freight remains exact for reconciliation.
  // The shared schema caps each component at 10^12 fen, so the result is safe.
  const count = BigInt(quantity);
  const freightPerUnit = (BigInt(terms.freightCents) + count / 2n) / count;
  const landed = BigInt(terms.baseCents) + BigInt(terms.packagingCents) + freightPerUnit;
  return { ...terms, landedUnitCents: Number(landed) };
}

/** Recheck the selected restricted revision before accepting or finalizing. */
export function assertQuotePriceCurrent(
  pricing: QuotePricing | null | undefined,
  quantity: number | null,
  now: Date = new Date(),
): asserts pricing is QuotePricing {
  if (!pricing || calculateQuotePrice(pricing, quantity, null, now).landedUnitCents !== pricing.landedUnitCents) {
    throw unprocessable("该行需要重新核价。");
  }
}
