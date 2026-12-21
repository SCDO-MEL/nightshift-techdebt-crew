import { validateNonNegativeCents, validatePositiveInteger } from "./validators.js";

export interface PricedLineInput {
  readonly sku: string;
  readonly quantity: number;
  readonly unitPriceCents: number;
}

export interface PricingOptions {
  readonly taxRateBps?: number;
  readonly promoCode?: string;
}

export interface PricingBreakdown {
  readonly subtotalCents: number;
  readonly bulkDiscountCents: number;
  readonly promoDiscountCents: number;
  readonly taxableCents: number;
  readonly taxCents: number;
  readonly totalCents: number;
}

const PROMO_DISCOUNT_BPS: Readonly<Record<string, number>> = {
  NIGHTSHIFT10: 1000,
  EARLYBIRD5: 500,
};

function computeBulkDiscountBps(totalUnits: number): number {
  if (totalUnits >= 50) return 1200;
  if (totalUnits >= 20) return 700;
  if (totalUnits >= 10) return 300;
  return 0;
}

export function calculateOrderPricing(
  lines: readonly PricedLineInput[],
  options: PricingOptions = {},
): PricingBreakdown {
  if (lines.length === 0) {
    throw new Error("Order must contain at least one priced line");
  }

  const taxRateBps = options.taxRateBps ?? 1000;
  if (!Number.isInteger(taxRateBps) || taxRateBps < 0 || taxRateBps > 5000) {
    throw new Error("Invalid taxRateBps: must be an integer between 0 and 5000");
  }

  let subtotalCents = 0;
  let totalUnits = 0;

  for (const line of lines) {
    const qtyRes = validatePositiveInteger(line.quantity, `quantity for ${line.sku}`);
    if (!qtyRes.ok) throw new Error(qtyRes.error);
    const priceRes = validateNonNegativeCents(line.unitPriceCents, `unitPriceCents for ${line.sku}`);
    if (!priceRes.ok) throw new Error(priceRes.error);
    subtotalCents += qtyRes.value * priceRes.value;
    totalUnits += qtyRes.value;
  }

  const bulkBps = computeBulkDiscountBps(totalUnits);
  const bulkDiscountCents = Math.round((subtotalCents * bulkBps) / 10_000);
  const afterBulk = subtotalCents - bulkDiscountCents;

  const promoKey = options.promoCode?.trim().toUpperCase() ?? "";
  const promoBps = PROMO_DISCOUNT_BPS[promoKey] ?? 0;
  const rawPromo = Math.round((afterBulk * promoBps) / 10_000);
  // Cap promotional discount at $50.00 (5000 cents).
  const promoDiscountCents = Math.min(rawPromo, 5000, afterBulk);

  const taxableCents = Math.max(0, afterBulk - promoDiscountCents);
  const taxCents = Math.round((taxableCents * taxRateBps) / 10_000);
  const totalCents = taxableCents + taxCents;

  return {
    subtotalCents,
    bulkDiscountCents,
    promoDiscountCents,
    taxableCents,
    taxCents,
    totalCents,
  };
}
