import { GauntletError } from "../base/errors.ts";
import { Moments } from "../stats/describe.ts";
import type { Matrix } from "../stats/matrix.ts";
import { normalPdf, normalQuantile } from "../stats/special.ts";
import {
  ewmaCovariance,
  ledoitWolf,
  portfolioResults,
  quadratic,
  type ReturnPanel,
} from "./returns.ts";

const DAY_MS = 86_400_000;
const VAR_LEVEL = 0.99;

// Losses, as positive amounts.
export type TailRisk = {
  readonly valueAtRisk: number;
  // The mean loss beyond it.
  readonly shortfall: number;
};

// The value at risk is the loss that no more than 1 - level of the results
// went past, and the shortfall the mean of the worst 1 - level of them, with
// the last one counted in part (Acerbi and Tasche, 2002). There is no
// interpolation towards a smaller loss.
export function historicalRisk(
  results: Float64Array,
  level = VAR_LEVEL,
): TailRisk {
  checkLevel(level);
  if (results.length === 0) throw invalid("no results to take a quantile of");
  const losses = results.map((value) => -value).sort();
  const tail = losses.length * (1 - level);
  // 100 * (1 - 0.9) is a little less than 10.
  const beyond = Math.min(Math.floor(tail + 1e-9), losses.length - 1);
  const at = (rank: number): number => losses[losses.length - 1 - rank] ?? NaN;
  let sum = 0;
  for (let rank = 0; rank < beyond; rank += 1) sum += at(rank);
  const rest = Math.max(0, tail - beyond);
  const valueAtRisk = at(beyond);
  return { valueAtRisk, shortfall: (sum + rest * valueAtRisk) / tail };
}

// Each result over the deviation that was forecast for it, times the
// deviation forecast for now (Barone-Adesi, Giannopoulos, and Vosper, 1999).
// A quiet month in the window then does not make a loud today look quiet.
export function filteredResults(
  results: Float64Array,
  decay: number,
): Float64Array {
  const { length } = results;
  let sum = 0;
  for (const value of results) sum += value * value;
  const overall = sum / length;
  if (!(overall > 0)) return results.slice();
  // A market that stood still for a while has a deviation near zero, and the
  // first move after it would be thousands of them.
  const least = overall * MIN_VARIANCE_SHARE;
  let variance = overall;
  const scaled = results.map((value) => {
    const forecast = Math.sqrt(Math.max(variance, least));
    variance = decay * variance + (1 - decay) * value * value;
    return value / forecast;
  });
  const now = Math.sqrt(Math.max(variance, least));
  return scaled.map((value) => value * now);
}

const MIN_VARIANCE_SHARE = 0.01;

export type Shape = { readonly skewness: number; readonly excess: number };

// The quantile and the tail mean of a distribution that is normal but for
// its skewness and excess kurtosis, by the Cornish-Fisher expansion. The
// expansion stops being a quantile function when the two are large (Maillard,
// 2012), and can then name a smaller loss than the normal distribution does.
// It is never allowed to: the result is at least the normal one.
export function cornishFisher(
  deviation: number,
  shape: Shape,
  level = VAR_LEVEL,
): TailRisk & { readonly valid: boolean } {
  checkLevel(level);
  const { skewness: s, excess: k } = shape;
  const alpha = 1 - level;
  const z = normalQuantile(alpha);
  const expanded =
    z +
    ((z * z - 1) * s) / 6 +
    ((z ** 3 - 3 * z) * k) / 24 -
    ((2 * z ** 3 - 5 * z) * s * s) / 36;
  // Means of 1, x, x^2, x^3 over x < z, times alpha.
  const density = normalPdf(z);
  const m1 = -density;
  const m2 = alpha - z * density;
  const m3 = -(z * z + 2) * density;
  const mean =
    (m1 +
      ((m2 - alpha) * s) / 6 +
      ((m3 - 3 * m1) * k) / 24 -
      ((2 * m3 - 5 * m1) * s * s) / 36) /
    alpha;
  const a = k / 8 - (s * s) / 6;
  const b = s / 3;
  const c = 1 - k / 8 + (5 * s * s) / 36;
  // The derivative a z^2 + b z + c is never negative.
  const valid = (a > 0 && b * b <= 4 * a * c) || (a === 0 && b === 0);
  return {
    valueAtRisk: deviation * Math.max(-z, -expanded),
    shortfall: deviation * Math.max(density / alpha, -mean, -expanded),
    valid,
  };
}

export type PortfolioRisk = {
  readonly parametric: TailRisk;
  readonly filtered: TailRisk;
  // The larger of the two, each on its own.
  readonly worse: TailRisk;
};

export type Holding = { readonly symbol: string; readonly value: number };

// One history and what follows from it. The two covariance matrices take
// longer than everything else and do not depend on the portfolio.
export class RiskModel {
  readonly panel: ReturnPanel;
  readonly #decay: number;
  readonly #steps: number;
  readonly #index: ReadonlyMap<string, number>;
  readonly #covariances: readonly Matrix[];
  readonly #alone = new Map<string, number>();

  constructor(panel: ReturnPanel, decay: number) {
    this.panel = panel;
    this.#decay = decay;
    // Results of single steps are scaled to a day by the square root of time.
    // The losses of a day are less extreme than that, so it errs high.
    this.#steps = DAY_MS / panel.intervalMs;
    this.#index = new Map(
      panel.symbols.map((symbol, index) => [symbol, index]),
    );
    this.#covariances = [
      ewmaCovariance(panel, decay),
      ledoitWolf(panel).matrix,
    ];
  }

  covers(symbol: string): boolean {
    return this.#index.has(symbol);
  }

  // One day, 99%, two ways. Parametric: the larger of two variances, one that
  // follows the last days and one that is shrunk over all of them, with the
  // skewness and kurtosis of the portfolio. Filtered: the worst days there
  // were, at today's volatility.
  measure(holdings: readonly Holding[], level = VAR_LEVEL): PortfolioRisk {
    const values = this.#values(holdings);
    const results = portfolioResults(this.panel, values);
    const scale = Math.sqrt(this.#steps);
    const deviation = this.#deviation(values) * scale;
    const parametric = cornishFisher(deviation, this.#shape(results), level);
    const { valueAtRisk, shortfall } = historicalRisk(
      filteredResults(results, this.#decay),
      level,
    );
    // A tail in which every result was a gain has no loss in it.
    const filtered = {
      valueAtRisk: Math.max(0, valueAtRisk * scale),
      shortfall: Math.max(0, shortfall * scale),
    };
    return {
      parametric,
      filtered,
      worse: {
        valueAtRisk: Math.max(parametric.valueAtRisk, filtered.valueAtRisk),
        shortfall: Math.max(parametric.shortfall, filtered.shortfall),
      },
    };
  }

  // The value at risk of one unit of currency in one symbol, on its worse
  // side.
  alone(symbol: string): number {
    const known = this.#alone.get(symbol);
    if (known !== undefined) return known;
    const side = (value: number): number =>
      this.measure([{ symbol, value }]).worse.valueAtRisk;
    const risk = Math.max(side(1), side(-1));
    this.#alone.set(symbol, risk);
    return risk;
  }

  // How the parametric value at risk moves when each holding does. The
  // components add up to it (Euler), so they say who carries it. A negative
  // one is a hedge.
  components(
    holdings: readonly Holding[],
    level = VAR_LEVEL,
  ): readonly (Holding & {
    readonly marginal: number;
    readonly component: number;
  })[] {
    const values = this.#values(holdings);
    const total = this.measure(holdings, level).parametric.valueAtRisk;
    const matrix = this.#larger(values);
    const variance = quadratic(matrix, values);
    const slope = matrix.apply(values);
    return this.panel.symbols.map((symbol, index) => {
      const value = values[index] as number;
      const marginal =
        variance > 0 ? (total * (slope[index] as number)) / variance : 0;
      return { symbol, value, marginal, component: marginal * value };
    });
  }

  // What an order adds to the value at risk when it fills whole.
  contribution(
    holdings: readonly Holding[],
    order: Holding,
    level = VAR_LEVEL,
  ): {
    readonly before: number;
    readonly after: number;
    readonly added: number;
  } {
    const before = this.measure(holdings, level).worse.valueAtRisk;
    const after = this.measure([...holdings, order], level).worse.valueAtRisk;
    return { before, after, added: after - before };
  }

  #values(holdings: readonly Holding[]): number[] {
    const values = this.panel.symbols.map(() => 0);
    for (const { symbol, value } of holdings) {
      const index = this.#index.get(symbol);
      if (index === undefined) throw invalid(`no history of ${symbol}`);
      if (!Number.isFinite(value)) throw invalid(`${symbol} is worth ${value}`);
      values[index] = (values[index] as number) + value;
    }
    return values;
  }

  #larger(values: readonly number[]): Matrix {
    const [recent, shrunk] = this.#covariances as [Matrix, Matrix];
    return quadratic(recent, values) >= quadratic(shrunk, values)
      ? recent
      : shrunk;
  }

  #deviation(values: readonly number[]): number {
    return Math.sqrt(quadratic(this.#larger(values), values));
  }

  // Of a day: a sum of n independent steps has 1 / sqrt(n) of the skewness of
  // one and 1 / n of the excess kurtosis.
  #shape(results: Float64Array): Shape {
    const moments = Moments.of(results);
    if (moments.count < 2 || moments.min === moments.max) {
      return { skewness: 0, excess: 0 };
    }
    return {
      skewness: moments.skewness / Math.sqrt(this.#steps),
      excess: (moments.kurtosis - 3) / this.#steps,
    };
  }
}

function checkLevel(level: number): void {
  if (!(level > 0.5 && level < 1)) {
    throw invalid(`a level is between 0.5 and 1, not ${level}`);
  }
}

function invalid(message: string): GauntletError {
  return new GauntletError("invalid-argument", message);
}
