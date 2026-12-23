import {
  finite,
  finiteSeries,
  invalid,
  isRounding,
  openUnit,
  positive,
  wholeNumber,
} from "./check.ts";
import { autocorrelations, Moments } from "./describe.ts";
import { normalCdf, normalQuantile } from "./special.ts";
import { longRunVariance, neweyWestLag } from "./timeseries.ts";
import type { Estimate, Series } from "./types.ts";

// Sharpe ratios in this file are per period, the period of the returns, and
// not annualized, unless a name says so. Mixing the two is the usual way to
// get a deflated Sharpe ratio of 1. Returns are in excess of what the capital
// earns idle.
export type SharpeStats = {
  readonly sharpe: number;
  readonly n: number;
  // Moment ratios. A normal distribution has 0 and 3.
  readonly skewness: number;
  readonly kurtosis: number;
};

export function sharpeStats(returns: Series): SharpeStats {
  const moments = Moments.of(finiteSeries(returns, "returns", 3));
  if (isRounding(moments.deviation, moments.mean)) {
    throw invalid("the returns do not vary, so there is no Sharpe ratio");
  }
  return {
    sharpe: moments.mean / moments.deviation,
    n: moments.count,
    skewness: moments.skewness,
    kurtosis: moments.kurtosis,
  };
}

// n times the variance of an estimated Sharpe ratio for independent returns
// of any shape (Mertens, 2002). For normal returns it is 1 + SR^2 / 2. Losses
// with a long tail make it larger.
function mertensVariance(stats: SharpeStats): number {
  const { sharpe, skewness, kurtosis } = stats;
  finite(sharpe, "sharpe");
  const variance =
    1 -
    finite(skewness, "skewness") * sharpe +
    ((finite(kurtosis, "kurtosis") - 1) / 4) * sharpe * sharpe;
  if (!(variance > 0)) {
    throw invalid("no distribution has this skewness and kurtosis");
  }
  return variance;
}

export function mertensStandardError(stats: SharpeStats): number {
  return Math.sqrt(mertensVariance(stats) / wholeNumber(stats.n, "n", 2));
}

export type SharpeEstimate = Estimate & {
  readonly standardError: number;
  readonly lag: number;
};

// The Sharpe ratio with a standard error that also allows for returns that
// depend on earlier ones (Lo, 2002, the general case): the long-run variance
// of the ratio's influence function. With lag 0 it is Mertens' formula.
export function sharpeRatio(
  returns: Series,
  options: { readonly lag?: number; readonly level?: number } = {},
): SharpeEstimate {
  const x = finiteSeries(returns, "returns", 3);
  const level = openUnit(options.level ?? 0.95, "level");
  const lag = options.lag ?? neweyWestLag(x.length);
  const moments = Moments.of(x);
  const { sharpe: value, n } = sharpeStats(x);
  const spread = Math.sqrt((moments.variance * (n - 1)) / n);
  const ratio = moments.mean / spread;
  const influence = x.map((entry) => {
    const z = (entry - moments.mean) / spread;
    return z - (ratio / 2) * (z * z - 1);
  });
  const standardError = Math.sqrt(longRunVariance(influence, lag) / n);
  const reach = -normalQuantile((1 - level) / 2) * standardError;
  return {
    value,
    low: value - reach,
    high: value + reach,
    level,
    n,
    standardError,
    lag,
  };
}

export type AnnualizedSharpe = {
  readonly value: number;
  readonly standardError: number;
  // The square root of periodsPerYear when returns are uncorrelated, smaller
  // when gains follow gains.
  readonly factor: number;
  readonly lag: number;
};

// Lo's scaling (2002): SR(q) = SR q / sqrt(q + 2 sum (q - k) rho_k). The
// square root of time is for uncorrelated returns only. Smoothed or trending
// returns have a true yearly ratio well under it. Autocorrelations past `lag`
// are taken as 0, because a year of hourly bars has more lags than data. The
// standard error scales by the same factor and treats the factor as known.
export function annualizedSharpe(
  returns: Series,
  periodsPerYear: number,
  options: { readonly lag?: number } = {},
): AnnualizedSharpe {
  const q = positive(periodsPerYear, "periodsPerYear");
  const { value, standardError, lag } = sharpeRatio(returns, options);
  const correlations = autocorrelations(returns, lag);
  let sum = q;
  for (let k = 1; k <= lag && k < q; k += 1) {
    sum += 2 * (q - k) * (correlations[k] as number);
  }
  if (!(sum > 0)) {
    throw invalid(
      `the first ${lag} autocorrelations add up to a yearly variance under 0`,
    );
  }
  const factor = q / Math.sqrt(sum);
  return {
    value: value * factor,
    standardError: standardError * factor,
    factor,
    lag,
  };
}

// The probability that the true Sharpe ratio is above the benchmark, in the
// sense of one minus a one-sided p-value (Bailey and Lopez de Prado, 2012).
// It assumes independent returns.
export function probabilisticSharpe(stats: SharpeStats, benchmark = 0): number {
  finite(benchmark, "benchmark");
  wholeNumber(stats.n, "n", 2);
  return normalCdf(
    ((stats.sharpe - benchmark) * Math.sqrt(stats.n - 1)) /
      Math.sqrt(mertensVariance(stats)),
  );
}

const EULER_GAMMA = 0.5772156649015329;

// The Sharpe ratio the best of `trials` worthless strategies is expected to
// show, when their estimated ratios have this variance.
export function expectedMaxSharpe(
  trials: number,
  varianceOfSharpes: number,
): number {
  positive(trials, "trials");
  if (trials < 1) throw invalid(`trials is ${trials}`);
  if (!(varianceOfSharpes >= 0) || varianceOfSharpes === Infinity) {
    throw invalid(`varianceOfSharpes is ${varianceOfSharpes}`);
  }
  // The approximation is for a maximum. One trial has none.
  if (trials === 1) return 0;
  return (
    Math.sqrt(varianceOfSharpes) *
    (-(1 - EULER_GAMMA) * normalQuantile(1 / trials) -
      EULER_GAMMA * normalQuantile(1 / (trials * Math.E)))
  );
}

export type DeflatedSharpe = {
  // The probability that the true ratio is above 0 given how many were tried.
  readonly probability: number;
  // The ratio that luck alone would have reached.
  readonly threshold: number;
};

// Bailey and Lopez de Prado (2014). `trials` counts every configuration that
// was looked at, the discarded ones too, and varianceOfSharpes is the variance
// of their per-period ratios. Variants of one idea move together, and the
// number of independent trials is then smaller: passing the full count errs on
// the strict side. A trial left out of the count errs on the other.
export function deflatedSharpe(
  stats: SharpeStats,
  trials: number,
  varianceOfSharpes: number,
): DeflatedSharpe {
  const threshold = expectedMaxSharpe(trials, varianceOfSharpes);
  return { probability: probabilisticSharpe(stats, threshold), threshold };
}

// How many returns it takes before a ratio like this one is above the
// benchmark with the given confidence. Infinity when it is not above it.
export function minimumTrackRecord(
  stats: Omit<SharpeStats, "n">,
  benchmark = 0,
  confidence = 0.95,
): number {
  finite(benchmark, "benchmark");
  openUnit(confidence, "confidence");
  if (stats.sharpe <= benchmark) return Number.POSITIVE_INFINITY;
  const reach = normalQuantile(confidence) / (stats.sharpe - benchmark);
  return 1 + mertensVariance({ ...stats, n: 2 }) * reach * reach;
}
