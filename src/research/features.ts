import { GauntletError } from "../base/errors.ts";
import type { CandleSeries } from "../market/index.ts";
import { rank } from "../stats/index.ts";
import type { GridSymbol } from "./data.ts";

// Every feature is a column with one value for each bar, known at the close
// of that bar. NaN means that it cannot be said: too early, or a candle in
// the window is missing. A window with a hole is not a window.

// Mean and variance of the last `size` values, in constant time. Sliding
// updates collect rounding errors, so the sums are made again from the values
// once per window.
export class RollingMoments {
  readonly size: number;
  readonly #values: Float64Array;
  #seen = 0;
  #at = 0;
  #mean = 0;
  #squares = 0;

  constructor(size: number) {
    this.size = windowOf(size, 1);
    this.#values = new Float64Array(size);
  }

  push(value: number): void {
    // Everything before a hole is of no use to a later window.
    if (!Number.isFinite(value)) {
      this.#seen = 0;
      this.#at = 0;
      return;
    }
    const old = this.#values[this.#at] as number;
    this.#values[this.#at] = value;
    this.#at = (this.#at + 1) % this.size;
    this.#seen += 1;
    if (this.#seen < this.size) return;
    if (this.#at === 0) {
      this.#refresh();
      return;
    }
    const before = this.#mean;
    this.#mean += (value - old) / this.size;
    this.#squares += (value - old) * (value - this.#mean + old - before);
  }

  #refresh(): void {
    let sum = 0;
    for (const value of this.#values) sum += value;
    this.#mean = sum / this.size;
    let squares = 0;
    for (const value of this.#values) squares += (value - this.#mean) ** 2;
    this.#squares = squares;
  }

  get mean(): number {
    return this.#seen < this.size ? Number.NaN : this.#mean;
  }

  // Divides by n - 1.
  get variance(): number {
    if (this.#seen < this.size || this.size < 2) return Number.NaN;
    return Math.max(0, this.#squares) / (this.size - 1);
  }
}

function windowOf(size: number, least: number): number {
  if (!Number.isSafeInteger(size) || size < least) {
    throw new GauntletError(
      "invalid-argument",
      `a window of ${size}, and it takes ${least} or more`,
    );
  }
  return size;
}

function rolling(
  values: Float64Array,
  window: number,
  read: (moments: RollingMoments, value: number) => number,
): Float64Array {
  const moments = new RollingMoments(window);
  return values.map((value) => {
    moments.push(value);
    return read(moments, value);
  });
}

export function rollingMean(
  values: Float64Array,
  window: number,
): Float64Array {
  return rolling(values, window, (moments) => moments.mean);
}

// log(close / close of the bar before).
export function logReturns(close: Float64Array): Float64Array {
  return momentum(close, 1);
}

// The log return over `lookback` bars that ended `skip` bars ago.
export function momentum(
  close: Float64Array,
  lookback: number,
  skip = 0,
): Float64Array {
  windowOf(lookback, 1);
  windowOf(skip, 0);
  return close.map((_, bar) =>
    Math.log(
      (close[bar - skip] ?? Number.NaN) /
        (close[bar - skip - lookback] ?? Number.NaN),
    ),
  );
}

export function reversal(close: Float64Array, lookback: number): Float64Array {
  return momentum(close, lookback).map((value) => -value);
}

export const VOLATILITY_ESTIMATORS = [
  "close-close",
  "parkinson",
  "garman-klass",
  "rogers-satchell",
  "yang-zhang",
] as const;
export type VolatilityEstimator = (typeof VOLATILITY_ESTIMATORS)[number];

// The standard deviation of the log return of one bar. The four that use the
// range see more of the path and need fewer bars for the same precision.
// Parkinson and Garman-Klass take the drift to be zero. Only close-close and
// Yang-Zhang see a gap between two bars.
export function realizedVolatility(
  candles: CandleSeries,
  estimator: VolatilityEstimator,
  window: number,
): Float64Array {
  const { open, high, low, close } = candles;
  const perBar = (
    term: (o: number, h: number, l: number, c: number) => number,
  ): Float64Array =>
    open.map((o, bar) =>
      term(o, high[bar] as number, low[bar] as number, close[bar] as number),
    );
  const rogersSatchell = (): Float64Array =>
    perBar(
      (o, h, l, c) =>
        Math.log(h / c) * Math.log(h / o) + Math.log(l / c) * Math.log(l / o),
    );
  const root = (value: number): number => Math.sqrt(Math.max(0, value));
  const meanOf = (terms: Float64Array): Float64Array =>
    rollingMean(terms, window).map(root);
  switch (estimator) {
    case "close-close":
      windowOf(window, 2);
      return rolling(logReturns(close), window, (moments) =>
        Math.sqrt(moments.variance),
      );
    case "parkinson":
      return meanOf(perBar((_, h, l) => Math.log(h / l) ** 2 / (4 * Math.LN2)));
    case "garman-klass":
      return meanOf(
        perBar(
          (o, h, l, c) =>
            Math.log(h / l) ** 2 / 2 -
            (2 * Math.LN2 - 1) * Math.log(c / o) ** 2,
        ),
      );
    case "rogers-satchell":
      return meanOf(rogersSatchell());
    case "yang-zhang": {
      windowOf(window, 2);
      const jump = open.map((o, bar) =>
        Math.log(o / (close[bar - 1] ?? Number.NaN)),
      );
      const inside = perBar((o, _h, _l, c) => Math.log(c / o));
      const variance = (values: Float64Array): Float64Array =>
        rolling(values, window, (moments) => moments.variance);
      const overnight = variance(jump);
      const day = variance(inside);
      const range = rollingMean(rogersSatchell(), window);
      // The weight that makes the variance of the estimator smallest (Yang and
      // Zhang, 2000).
      const k = 0.34 / (1.34 + (window + 1) / (window - 1));
      return overnight.map((value, bar) =>
        root(
          value + k * (day[bar] as number) + (1 - k) * (range[bar] as number),
        ),
      );
    }
  }
}

// The mean of the last rates paid, one reading for each bar. Positive: a long
// pays.
export function fundingCarry(item: GridSymbol, window: number): Float64Array {
  const last = Float64Array.from(
    item.fundingRow,
    (row) => item.funding?.rate[row] ?? Number.NaN,
  );
  return rollingMean(last, window);
}

// log(volume / mean volume of the `window` bars before this one).
export function relativeVolume(
  volume: Float64Array,
  window: number,
): Float64Array {
  const usual = rollingMean(volume, window);
  return volume.map((value, bar) => {
    const ratio = value / (usual[bar - 1] ?? Number.NaN);
    return ratio > 0 && ratio < Number.POSITIVE_INFINITY
      ? Math.log(ratio)
      : Number.NaN;
  });
}

// Against the mean and the deviation of the last `window` values, this one
// included. There is no version over the whole column: its mean would hold
// the future.
export function trailingZScore(
  values: Float64Array,
  window: number,
): Float64Array {
  windowOf(window, 2);
  return rolling(values, window, (moments, value) => {
    const deviation = Math.sqrt(moments.variance);
    return deviation > 0 ? (value - moments.mean) / deviation : Number.NaN;
  });
}

// From -0.5 for the lowest to 0.5 for the highest. Ties share the mean, one
// value alone gets 0, and NaN stays out of the ranking.
export function centredRanks(values: ArrayLike<number>): Float64Array {
  const result = new Float64Array(values.length).fill(Number.NaN);
  const present = Array.from(values, (_, index) => index).filter((index) =>
    Number.isFinite(values[index]),
  );
  const { ranks } = rank(present.map((index) => values[index] as number));
  present.forEach((index, at) => {
    result[index] =
      present.length === 1
        ? 0
        : ((ranks[at] as number) - 1) / (present.length - 1) - 0.5;
  });
  return result;
}

export function crossSectionalRanks(
  columns: readonly Float64Array[],
): Float64Array[] {
  const length = columns[0]?.length ?? 0;
  if (columns.some((column) => column.length !== length)) {
    throw new GauntletError("invalid-argument", "the columns differ in length");
  }
  const result = columns.map(() => new Float64Array(length));
  for (let bar = 0; bar < length; bar += 1) {
    const ranks = centredRanks(columns.map((column) => column[bar] as number));
    ranks.forEach((value, index) => {
      (result[index] as Float64Array)[bar] = value;
    });
  }
  return result;
}

// The weights of (1 - L)^d. For d between 0 and 1 they fall off slowly, and a
// series differenced this way loses its unit root and keeps some memory of
// its level.
export function fractionalWeights(d: number, width: number): Float64Array {
  if (!Number.isFinite(d) || d < 0) {
    throw new GauntletError("invalid-argument", `an order of ${d}`);
  }
  const weights = new Float64Array(windowOf(width, 1));
  weights[0] = 1;
  for (let k = 1; k < width; k += 1) {
    weights[k] = (-(weights[k - 1] as number) * (d - k + 1)) / k;
  }
  return weights;
}

// With a window of fixed width, so that early and late values are made by the
// same rule (Lopez de Prado, 2018, section 5.5).
export function fractionalDifference(
  values: Float64Array,
  d: number,
  width: number,
): Float64Array {
  const weights = fractionalWeights(d, width);
  return values.map((_, bar) => {
    if (bar + 1 < width) return Number.NaN;
    let sum = 0;
    for (let k = 0; k < width; k += 1) {
      sum += (weights[k] as number) * (values[bar - k] as number);
    }
    return sum;
  });
}
