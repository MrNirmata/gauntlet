import { GauntletError } from "../base/errors.ts";
import {
  type Fixed,
  ONE,
  quantize,
  type Rounding,
  ZERO,
} from "../base/fixed.ts";
import type { Instrument, Side } from "./types.ts";

const PERP_DECIMALS = 6;
const SIGNIFICANT_FIGURES = 5;

// passive: never worse than the price asked for, so a buy goes down and a
// sell goes up. aggressive: the other way, for an order that has to cross.
// nearest: the closest valid price, and the passive one of two that are
// equally close.
export type PriceMode = "passive" | "aggressive" | "nearest";

type SizeRule = Pick<Instrument, "sizeDecimals">;

function checkedDecimals(instrument: SizeRule): number {
  const decimals = instrument.sizeDecimals;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > PERP_DECIMALS) {
    throw new GauntletError(
      "invalid-argument",
      `size decimals must be 0 to ${PERP_DECIMALS}, not ${decimals}`,
    );
  }
  return decimals;
}

// The distance between valid prices in the decade that holds this price. The
// top of a decade is valid under the step of the decade below it, so rounding
// up across it lands on a valid price.
export function priceStep(instrument: SizeRule, price: Fixed): Fixed {
  if (price <= 0n) {
    throw new GauntletError("invalid-argument", "a price must be positive");
  }
  const byDecimals =
    ONE / 10n ** BigInt(PERP_DECIMALS - checkedDecimals(instrument));
  const digits = price.toString().length;
  const byFigures = 10n ** BigInt(Math.max(0, digits - SIGNIFICANT_FIGURES));
  const step = byFigures > byDecimals ? byFigures : byDecimals;
  return (step < ONE ? step : ONE) as Fixed;
}

export function isValidPrice(instrument: SizeRule, price: Fixed): boolean {
  return price > 0n && price % priceStep(instrument, price) === 0n;
}

export function roundPrice(
  instrument: SizeRule,
  price: Fixed,
  side: Side,
  mode: PriceMode,
): Fixed {
  const step = priceStep(instrument, price);
  const below = quantize(price, step, "floor");
  const above = quantize(price, step, "ceil");
  const passive = side === "buy" ? below : above;
  const aggressive = side === "buy" ? above : below;
  let rounded = mode === "aggressive" ? aggressive : passive;
  if (mode === "nearest" && price - below !== above - price) {
    rounded = price - below < above - price ? below : above;
  }
  if (rounded === ZERO) {
    throw new GauntletError(
      "invalid-argument",
      "the price is below the smallest valid one",
    );
  }
  return rounded;
}

export function sizeStep(instrument: SizeRule): Fixed {
  return (ONE / 10n ** BigInt(checkedDecimals(instrument))) as Fixed;
}

export function isValidSize(instrument: SizeRule, size: Fixed): boolean {
  return size > 0n && size % sizeStep(instrument) === 0n;
}

// Down by default: an order is never larger than what was asked for. The
// result can be zero, which is not an order.
export function roundSize(
  instrument: SizeRule,
  size: Fixed,
  rounding: Rounding = "down",
): Fixed {
  return quantize(size, sizeStep(instrument), rounding);
}
