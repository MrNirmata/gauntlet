import { type Fixed, fromFloat, quantize, toNumber } from "../base/fixed.ts";
import type { Instrument } from "../market/types.ts";
import { OrderBook, type RestingOrder } from "./book.ts";
import { compileTiers, type Tiers } from "./margin.ts";
import { finestTick, type MarketSpec } from "./rules.ts";

// An average that forgets, over samples that do not come at even times.
class Ema {
  readonly #windowMs: number;
  #numerator = 0;
  #denominator = 0;
  #at: number | undefined;

  constructor(windowMs: number) {
    this.#windowMs = windowMs;
  }

  // The first sample has no time behind it and counts for one millisecond.
  add(sample: number, now: number): void {
    const elapsed = this.#at === undefined ? 1 : now - this.#at;
    if (elapsed <= 0) return;
    const keep = Math.exp(-elapsed / this.#windowMs);
    this.#numerator = this.#numerator * keep + sample * elapsed;
    this.#denominator = this.#denominator * keep + elapsed;
    this.#at = now;
  }

  get value(): number | undefined {
    return this.#denominator === 0
      ? undefined
      : this.#numerator / this.#denominator;
  }
}

const BASIS_WINDOW_MS = 150_000;
const BOOK_WINDOW_MS = 30_000;

// The interest rate and the clamp are for eight hours. A payment is made
// every hour for an eighth of that.
const INTEREST = 0.0001;
const CLAMP = 0.0005;
const PERIOD_SHARE = 1 / 8;
export const FUNDING_CAP = 0.005;

export function fundingRate(premium: number, cap = FUNDING_CAP): number {
  const drift = Math.min(CLAMP, Math.max(-CLAMP, INTEREST - premium));
  const rate = (premium + drift) * PERIOD_SHARE;
  return Math.min(cap, Math.max(-cap, rate));
}

// How far the prices one could really trade at are from the oracle, as a
// fraction of it.
export function premiumOf(
  oracle: number,
  impactBid: number | undefined,
  impactAsk: number | undefined,
): number {
  const above = impactBid === undefined ? 0 : Math.max(impactBid - oracle, 0);
  const below = impactAsk === undefined ? 0 : Math.max(oracle - impactAsk, 0);
  return (above - below) / oracle;
}

export class Market<T extends RestingOrder> {
  readonly index: number;
  readonly symbol: string;
  readonly instrument: Instrument;
  readonly impactNotional: Fixed;
  readonly tiers: Tiers;
  readonly book = new OrderBook<T>();
  mark: Fixed | undefined;
  // The mark before the last one. Auto-deleveraging closes at it.
  previousMark: Fixed | undefined;
  oracle: Fixed | undefined;
  last: Fixed | undefined;
  halted: string | undefined;
  readonly #basis = new Ema(BASIS_WINDOW_MS);
  readonly #middle = new Ema(BOOK_WINDOW_MS);
  #premiumSum = 0;
  #premiumCount = 0;

  constructor(index: number, spec: MarketSpec) {
    this.index = index;
    this.symbol = spec.instrument.symbol;
    this.instrument = spec.instrument;
    this.impactNotional = spec.impactNotional;
    this.tiers = compileTiers(spec.tiers);
  }

  // Down to the decimals of the instrument. An unrealized result is then
  // exact, like the notional of a trade.
  roundMark(price: Fixed): Fixed {
    const tick = finestTick(this.instrument);
    const rounded = quantize(price, tick, "half-even");
    return rounded > 0n ? rounded : tick;
  }

  setMark(mark: Fixed): void {
    this.previousMark = this.mark ?? mark;
    this.mark = mark;
  }

  // The median of the oracle price with the usual basis of this book added,
  // the middle of this book, and the perp price elsewhere. Moving one of the
  // three does not move the mark.
  computeMark(now: number, elsewhere: Fixed | undefined): Fixed {
    const oracle = toNumber(this.oracle as Fixed);
    const bid = this.book.best("buy");
    const ask = this.book.best("sell");
    if (bid !== undefined && ask !== undefined) {
      this.#basis.add((toNumber(bid) + toNumber(ask)) / 2 - oracle, now);
    }
    const inputs = [oracle + (this.#basis.value ?? 0)];
    const own = [bid, ask, this.last]
      .filter((price) => price !== undefined)
      .map(toNumber);
    if (own.length > 0) {
      const middle = median(own);
      this.#middle.add(middle, now);
      inputs.push(middle);
    }
    if (elsewhere !== undefined) inputs.push(toNumber(elsewhere));
    if (inputs.length === 2 && this.#middle.value !== undefined) {
      inputs.push(this.#middle.value);
    }
    return this.roundMark(fromFloat(Math.max(0, median(inputs))));
  }

  samplePremium(): void {
    if (this.oracle === undefined) return;
    this.#premiumSum += premiumOf(
      toNumber(this.oracle),
      this.book.impactPrice("buy", this.impactNotional),
      this.book.impactPrice("sell", this.impactNotional),
    );
    this.#premiumCount += 1;
  }

  // The average since the last call.
  takePremium(): number | undefined {
    if (this.#premiumCount === 0) return undefined;
    const premium = this.#premiumSum / this.#premiumCount;
    this.#premiumSum = 0;
    this.#premiumCount = 0;
    return premium;
  }
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  const high = sorted[middle] as number;
  return sorted.length % 2 === 1
    ? high
    : ((sorted[middle - 1] as number) + high) / 2;
}
