import {
  finite,
  finiteSeries,
  invalid,
  isConstant,
  probability,
  sameLength,
  wholeNumber,
} from "./check.ts";
import type { Series } from "./types.ts";

// Mean and central moments in one pass, by Welford's update. Two of them
// merge into what one pass over both halves gives (Pebay, 2008), so workers
// can each keep their own.
export class Moments {
  #count = 0;
  #mean = 0;
  #m2 = 0;
  #m3 = 0;
  #m4 = 0;
  #min = Number.POSITIVE_INFINITY;
  #max = Number.NEGATIVE_INFINITY;

  static of(values: Series): Moments {
    const moments = new Moments();
    for (let index = 0; index < values.length; index += 1) {
      moments.push(values[index] as number);
    }
    return moments;
  }

  push(value: number): void {
    finite(value, "value");
    const before = this.#count;
    const n = before + 1;
    const delta = value - this.#mean;
    const part = delta / n;
    const square = part * part;
    const term = delta * part * before;
    this.#count = n;
    this.#mean += part;
    this.#m4 +=
      term * square * (n * n - 3 * n + 3) +
      6 * square * this.#m2 -
      4 * part * this.#m3;
    this.#m3 += term * part * (n - 2) - 3 * part * this.#m2;
    this.#m2 += term;
    if (value < this.#min) this.#min = value;
    if (value > this.#max) this.#max = value;
  }

  merge(other: Moments): Moments {
    const merged = new Moments();
    const a = this.#count;
    const b = other.#count;
    const n = a + b;
    if (n === 0) return merged;
    const delta = other.#mean - this.#mean;
    const part = delta / n;
    const cross = delta * part * a * b;
    merged.#count = n;
    merged.#mean = this.#mean + part * b;
    merged.#m2 = this.#m2 + other.#m2 + cross;
    merged.#m3 =
      this.#m3 +
      other.#m3 +
      cross * part * (a - b) +
      3 * part * (a * other.#m2 - b * this.#m2);
    merged.#m4 =
      this.#m4 +
      other.#m4 +
      cross * part * part * (a * a - a * b + b * b) +
      6 * part * part * (a * a * other.#m2 + b * b * this.#m2) +
      4 * part * (a * other.#m3 - b * this.#m3);
    merged.#min = Math.min(this.#min, other.#min);
    merged.#max = Math.max(this.#max, other.#max);
    return merged;
  }

  get count(): number {
    return this.#count;
  }

  get mean(): number {
    this.#need(1);
    return this.#mean;
  }

  get min(): number {
    this.#need(1);
    return this.#min;
  }

  get max(): number {
    this.#need(1);
    return this.#max;
  }

  // Divides by n - 1.
  get variance(): number {
    this.#need(2);
    return this.#m2 / (this.#count - 1);
  }

  get deviation(): number {
    return Math.sqrt(this.variance);
  }

  get standardError(): number {
    return Math.sqrt(this.variance / this.#count);
  }

  // The plain moment ratio m3 / m2^1.5, with no small-sample correction.
  get skewness(): number {
    this.#needSpread();
    return (Math.sqrt(this.#count) * this.#m3) / this.#m2 ** 1.5;
  }

  // The plain moment ratio m4 / m2^2. It is 3 for a normal distribution, not
  // 0: the Sharpe ratio formulas take it that way.
  get kurtosis(): number {
    this.#needSpread();
    return (this.#count * this.#m4) / (this.#m2 * this.#m2);
  }

  #need(count: number): void {
    if (this.#count < count) {
      throw invalid(`${this.#count} values, and this needs ${count}`);
    }
  }

  #needSpread(): void {
    this.#need(2);
    if (this.#m2 === 0) {
      throw invalid("every value is the same, so there is no shape to measure");
    }
  }
}

export function mean(values: Series): number {
  return Moments.of(values).mean;
}

export function variance(values: Series): number {
  return Moments.of(values).variance;
}

// Hyndman and Fan's type 7, linear between order statistics: what numpy,
// R and spreadsheets give by default.
export function quantile(values: Series, p: number): number {
  return quantileOfSorted(finiteSeries(values, "values").sort(), p);
}

export function quantileOfSorted(sorted: Float64Array, p: number): number {
  probability(p, "p");
  if (sorted.length === 0) throw invalid("a quantile of no values");
  const position = p * (sorted.length - 1);
  const below = Math.floor(position);
  const low = sorted[below] as number;
  const high = sorted[Math.min(below + 1, sorted.length - 1)] as number;
  return low + (position - below) * (high - low);
}

export function median(values: Series): number {
  return quantile(values, 0.5);
}

// Divides by n - 1.
export function covariance(a: Series, b: Series): number {
  sameLength(a, b, "a", "b");
  const x = finiteSeries(a, "a", 2);
  const y = finiteSeries(b, "b", 2);
  const meanX = mean(x);
  const meanY = mean(y);
  let sum = 0;
  for (let index = 0; index < x.length; index += 1) {
    sum += ((x[index] as number) - meanX) * ((y[index] as number) - meanY);
  }
  return sum / (x.length - 1);
}

export function correlation(a: Series, b: Series): number {
  if (isConstant(a) || isConstant(b)) {
    throw invalid("a constant series has no correlation with anything");
  }
  const value =
    covariance(a, b) / Math.sqrt(variance(a)) / Math.sqrt(variance(b));
  return Math.min(1, Math.max(-1, value));
}

export function spearman(a: Series, b: Series): number {
  sameLength(a, b, "a", "b");
  return correlation(rank(a).ranks, rank(b).ranks);
}

// Weighted means with weight (1 - alpha)^age, normalized by the weight there
// is so far. Without that the first value counts for as much as 1 / alpha
// ordinary ones.
export function ewma(values: Series, alpha: number): Float64Array {
  if (!(alpha > 0 && alpha <= 1)) {
    throw invalid(`alpha is ${alpha} and has to be in (0, 1]`);
  }
  const x = finiteSeries(values, "values", 0);
  let weight = 0;
  let level = 0;
  return x.map((value) => {
    weight = weight * (1 - alpha) + 1;
    level += (value - level) / weight;
    return level;
  });
}

export function alphaOfHalfLife(halfLife: number): number {
  if (!(halfLife > 0)) throw invalid("a half-life has to be positive");
  return -Math.expm1(-Math.LN2 / halfLife);
}

export type Ranking = {
  // From 1. Values that tie share the mean of their ranks.
  readonly ranks: Float64Array;
  // The sum of t^3 - t over groups of t equal values.
  readonly tieTerm: number;
};

export function rank(values: Series): Ranking {
  const x = finiteSeries(values, "values", 0);
  const order = new Uint32Array(x.length).map((_, index) => index);
  order.sort((a, b) => (x[a] as number) - (x[b] as number));
  const ranks = new Float64Array(x.length);
  let tieTerm = 0;
  for (let start = 0; start < order.length; ) {
    const value = x[order[start] as number];
    let end = start + 1;
    while (end < order.length && x[order[end] as number] === value) end += 1;
    for (let at = start; at < end; at += 1) {
      ranks[order[at] as number] = (start + 1 + end) / 2;
    }
    const size = end - start;
    tieTerm += size * size * size - size;
    start = end;
  }
  return { ranks, tieTerm };
}

// Autocovariances for lags 0 to maxLag, each divided by n and not by the
// number of pairs. That keeps the sequence positive semidefinite, and the
// long-run variances built from it cannot go negative with a Bartlett kernel.
export function autocovariances(values: Series, maxLag: number): Float64Array {
  const x = finiteSeries(values, "values", 1);
  wholeNumber(maxLag, "maxLag");
  if (maxLag >= x.length) {
    throw invalid(`lag ${maxLag} needs more than ${x.length} values`);
  }
  const centre = mean(x);
  const centred = x.map((value) => value - centre);
  const result = new Float64Array(maxLag + 1);
  for (let lag = 0; lag <= maxLag; lag += 1) {
    let sum = 0;
    for (let t = lag; t < x.length; t += 1) {
      sum += (centred[t] as number) * (centred[t - lag] as number);
    }
    result[lag] = sum / x.length;
  }
  return result;
}

// Lags 0 to maxLag. The first is 1.
export function autocorrelations(values: Series, maxLag: number): Float64Array {
  if (isConstant(values)) {
    throw invalid("a constant series has no autocorrelation");
  }
  const covariances = autocovariances(values, maxLag);
  const scale = covariances[0] as number;
  return covariances.map((value) => value / scale);
}
