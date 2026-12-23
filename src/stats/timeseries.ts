import {
  finiteSeries,
  invalid,
  isConstant,
  isRounding,
  largestSize,
  openUnit,
  sameLength,
  wholeNumber,
} from "./check.ts";
import {
  autocorrelations,
  autocovariances,
  Moments,
  mean,
} from "./describe.ts";
import { chiSquare, normalP, studentT, symmetricP } from "./distributions.ts";
import { Matrix } from "./matrix.ts";
import { ols, type Regression } from "./regression.ts";
import { normalCdf, normalQuantile } from "./special.ts";
import type { Alternative, Estimate, Series, TestResult } from "./types.ts";

// The usual rule of thumb for a Bartlett window, 4 (n / 100)^(2/9). It is
// short for a strongly autocorrelated series.
export function neweyWestLag(n: number): number {
  return Math.min(n - 1, Math.floor(4 * (n / 100) ** (2 / 9)));
}

// n times the variance of the mean of an autocorrelated series (Newey and
// West, 1987). Bartlett weights keep it from going negative.
export function longRunVariance(
  values: Series,
  lag = neweyWestLag(values.length),
): number {
  const covariances = autocovariances(values, lag);
  let sum = covariances[0] as number;
  for (let k = 1; k <= lag; k += 1) {
    sum += 2 * (1 - k / (lag + 1)) * (covariances[k] as number);
  }
  return sum;
}

export type HacMean = Estimate & {
  readonly standardError: number;
  readonly lag: number;
};

export function neweyWestMean(
  values: Series,
  options: { readonly lag?: number; readonly level?: number } = {},
): HacMean {
  const x = finiteSeries(values, "values", 2);
  const level = openUnit(options.level ?? 0.95, "level");
  const lag = options.lag ?? neweyWestLag(x.length);
  const standardError = Math.sqrt(longRunVariance(x, lag) / x.length);
  const value = mean(x);
  const reach = -normalQuantile((1 - level) / 2) * standardError;
  return {
    value,
    low: value - reach,
    high: value + reach,
    level,
    n: x.length,
    standardError,
    lag,
  };
}

// Are the first `lags` autocorrelations all 0? For the residuals of a fitted
// ARMA model pass the number of its coefficients. It assumes constant
// variance, and returns with volatility clusters make it reject too often.
export function ljungBox(values: Series, lags: number, fitted = 0): TestResult {
  wholeNumber(lags, "lags", 1);
  wholeNumber(fitted, "fitted");
  if (fitted >= lags) throw invalid("lags has to exceed the fitted parameters");
  const n = values.length;
  const correlations = autocorrelations(values, lags);
  let sum = 0;
  for (let k = 1; k <= lags; k += 1) {
    sum += (correlations[k] as number) ** 2 / (n - k);
  }
  const statistic = n * (n + 2) * sum;
  return {
    test: "Ljung-Box",
    statistic,
    pValue: chiSquare(lags - fitted).sf(statistic),
    n,
  };
}

// Normality from skewness and kurtosis. The chi-square limit is slow to
// arrive: under a few hundred values the p-value is rough.
export function jarqueBera(values: Series): TestResult {
  const moments = Moments.of(finiteSeries(values, "values", 2));
  const n = moments.count;
  const statistic =
    (n / 6) * (moments.skewness ** 2 + (moments.kurtosis - 3) ** 2 / 4);
  return {
    test: "Jarque-Bera",
    statistic,
    pValue: chiSquare(2).sf(statistic),
    n,
  };
}

export type Trend = "none" | "constant" | "trend";

type Surface = {
  // Above max the p-value is 1, under min it is 0, and star is where one
  // polynomial hands over to the other.
  readonly max: number;
  readonly min: number;
  readonly star: number;
  readonly small: readonly number[];
  readonly large: readonly number[];
  // Critical values at 1%, 5% and 10%, as polynomials in 1/n.
  readonly critical: readonly (readonly number[])[];
};

// MacKinnon's response surfaces for one series: the p-values from his 1994
// paper and the critical values from the 2010 revision.
const DICKEY_FULLER: Readonly<Record<Trend, Surface>> = {
  none: {
    max: Number.POSITIVE_INFINITY,
    min: -19.04,
    star: -1.04,
    small: [0.6344, 1.2378, 0.032496],
    large: [0.4797, 0.93557, -0.06999, 0.033066],
    critical: [
      [-2.56574, -2.2358, -3.627, 0],
      [-1.941, -0.2686, -3.365, 31.223],
      [-1.61682, 0.2656, -2.714, 25.364],
    ],
  },
  constant: {
    max: 2.74,
    min: -18.83,
    star: -1.61,
    small: [2.1659, 1.4412, 0.038269],
    large: [1.7339, 0.93202, -0.12745, -0.010368],
    critical: [
      [-3.43035, -6.5393, -16.786, -79.433],
      [-2.86154, -2.8903, -4.234, -40.04],
      [-2.56677, -1.5384, -2.809, 0],
    ],
  },
  trend: {
    max: 0.7,
    min: -16.18,
    star: -2.89,
    small: [3.2512, 1.6047, 0.049588],
    large: [2.5261, 0.61654, -0.37956, -0.060285],
    critical: [
      [-3.95877, -9.0531, -28.428, -134.155],
      [-3.41049, -4.3904, -9.036, -45.374],
      [-3.12705, -2.5856, -3.925, -22.38],
    ],
  },
};

function polynomial(coefficients: readonly number[], x: number): number {
  return coefficients.reduceRight((sum, value) => sum * x + value, 0);
}

function dickeyFullerP(statistic: number, trend: Trend): number {
  const surface = DICKEY_FULLER[trend];
  if (statistic > surface.max) return 1;
  if (statistic < surface.min) return 0;
  return normalCdf(
    polynomial(
      statistic <= surface.star ? surface.small : surface.large,
      statistic,
    ),
  );
}

export type CriticalValues = {
  readonly onePercent: number;
  readonly fivePercent: number;
  readonly tenPercent: number;
};

export type UnitRootTest = TestResult & {
  readonly lags: number;
  readonly critical: CriticalValues;
};

// The null is a unit root: a small p-value speaks for a series that returns
// to its level (or its trend). `lags` is the number of lagged differences, or
// the criterion that picks it. Not rejecting is weak evidence of a unit root,
// since the test has little power against slow reversion. Run kpss as well,
// whose null is the other way round.
export function augmentedDickeyFuller(
  values: Series,
  options: {
    readonly trend?: Trend;
    readonly lags?: number | "aic" | "bic";
  } = {},
): UnitRootTest {
  const x = finiteSeries(values, "values", 6);
  if (isConstant(x)) throw invalid("a constant series has no unit root test");
  const trend = options.trend ?? "constant";
  const lags = options.lags ?? "aic";
  const terms = trend === "none" ? 0 : trend === "constant" ? 1 : 2;
  // Every difference used needs its lags and the regression a few rows more.
  const most = Math.floor(x.length / 2) - terms - 1;
  if (most < 0) throw invalid(`${x.length} values are too few for this trend`);
  const chosen =
    typeof lags === "number"
      ? wholeNumber(lags, "lags")
      : pickLags(x, trend, terms, lags, most);
  if (chosen > most) {
    throw invalid(`${chosen} lags are too many for ${x.length} values`);
  }
  const fit = dickeyFullerFit(x, trend, chosen, chosen);
  const statistic = fit.tStatistics[0] as number;
  const n = x.length - 1 - chosen;
  const at = (index: number): number =>
    polynomial(
      DICKEY_FULLER[trend].critical[index] as readonly number[],
      1 / n,
    );
  return {
    test: "augmented Dickey-Fuller",
    statistic,
    pValue: dickeyFullerP(statistic, trend),
    n,
    lags: chosen,
    critical: { onePercent: at(0), fivePercent: at(1), tenPercent: at(2) },
  };
}

function pickLags(
  x: Float64Array,
  trend: Trend,
  terms: number,
  criterion: "aic" | "bic",
  most: number,
): number {
  // Schwert's bound (1989). All candidates are fitted on the same rows, or
  // their likelihoods could not be compared.
  const bound = Math.min(most, Math.ceil(12 * (x.length / 100) ** 0.25));
  const rows = x.length - 1 - bound;
  const price = criterion === "aic" ? 2 : Math.log(rows);
  let best = 0;
  let lowest = Number.POSITIVE_INFINITY;
  for (let lags = 0; lags <= bound; lags += 1) {
    const { logLikelihood } = dickeyFullerFit(x, trend, lags, bound);
    const score = -2 * logLikelihood + price * (1 + terms + lags);
    if (score < lowest) {
      lowest = score;
      best = lags;
    }
  }
  return best;
}

// Regresses the difference on the level before it, `lags` earlier
// differences and the trend terms, leaving out the first `skipped` rows.
function dickeyFullerFit(
  x: Float64Array,
  trend: Trend,
  lags: number,
  skipped: number,
): Regression {
  const n = x.length - 1 - skipped;
  const difference = (t: number): number =>
    (x[t + 1] as number) - (x[t] as number);
  const column = (value: (t: number) => number): Float64Array =>
    new Float64Array(n).map((_, row) => value(row + skipped));
  const columns = [column((t) => x[t] as number)];
  for (let lag = 1; lag <= lags; lag += 1) {
    columns.push(column((t) => difference(t - lag)));
  }
  if (trend !== "none") columns.push(column(() => 1));
  if (trend === "trend") columns.push(column((t) => t + 1));
  return ols(Matrix.fromColumns(columns), column(difference));
}

export type KpssTest = TestResult & {
  readonly lags: number;
  // The published table runs from 1% to 10%. Outside it the p-value is the
  // nearer end, and this says on which side of it the real one is.
  readonly bound: "exact" | "at-most" | "at-least";
};

const KPSS_LEVELS = [0.1, 0.05, 0.025, 0.01] as const;
const KPSS_CRITICAL = {
  constant: [0.347, 0.463, 0.574, 0.739],
  trend: [0.119, 0.146, 0.176, 0.216],
} as const;

// The null is a series that is stationary around a level or a trend
// (Kwiatkowski and others, 1992). The lag defaults to the rule of Hobijn,
// Franses and Ooms (2004).
export function kpss(
  values: Series,
  options: {
    readonly trend?: "constant" | "trend";
    readonly lags?: number;
  } = {},
): KpssTest {
  const x = finiteSeries(values, "values", 4);
  if (isConstant(x)) throw invalid("a constant series has nothing to test");
  const n = x.length;
  const trend = options.trend ?? "constant";
  const centre = mean(x);
  const residuals =
    trend === "constant"
      ? x.map((value) => value - centre)
      : ols(Matrix.fromColumns([x.map(() => 1), x.map((_, t) => t + 1)]), x)
          .residuals;
  const lags = options.lags ?? hobijnLag(residuals);
  let level = 0;
  let sum = 0;
  for (const value of residuals) {
    level += value;
    sum += level * level;
  }
  const statistic = sum / (n * n) / longRunVariance(residuals, lags);
  const critical = KPSS_CRITICAL[trend];
  const result = { test: "KPSS", statistic, n, lags };
  if (statistic <= critical[0]) {
    return { ...result, pValue: KPSS_LEVELS[0], bound: "at-least" };
  }
  for (let k = 1; k < critical.length; k += 1) {
    const from = critical[k - 1] as number;
    const to = critical[k] as number;
    if (statistic >= to) continue;
    const high = KPSS_LEVELS[k - 1] as number;
    const low = KPSS_LEVELS[k] as number;
    const share = (statistic - from) / (to - from);
    return { ...result, pValue: high + share * (low - high), bound: "exact" };
  }
  return { ...result, pValue: KPSS_LEVELS[3], bound: "at-most" };
}

function hobijnLag(residuals: Float64Array): number {
  const n = residuals.length;
  const covariances = autocovariances(residuals, Math.floor(n ** (2 / 9)));
  let level = covariances[0] as number;
  let slope = 0;
  for (let k = 1; k < covariances.length; k += 1) {
    level += 2 * (covariances[k] as number);
    slope += 2 * k * (covariances[k] as number);
  }
  const rate = 1.1447 * Math.cbrt((slope / level) ** 2);
  const lag = Math.floor(rate * Math.cbrt(n));
  return Number.isFinite(lag) ? Math.min(lag, n - 1) : n - 1;
}

export type VarianceRatioTest = TestResult & {
  // Over 1 for a series that trends, under 1 for one that reverts.
  readonly ratio: number;
};

// Lo and MacKinlay (1988): the variance of q-period returns against q times
// that of one-period returns, from overlapping windows. By default the
// standard error allows for changing volatility. The normal limit needs q
// small next to n.
export function varianceRatio(
  returns: Series,
  q: number,
  options: { readonly homoskedastic?: boolean } = {},
): VarianceRatioTest {
  const x = finiteSeries(returns, "returns", 4);
  const n = x.length;
  wholeNumber(q, "q", 2);
  if (2 * q > n) throw invalid(`windows of ${q} in ${n} returns`);
  if (isConstant(x)) throw invalid("the returns do not vary");
  const centre = mean(x);
  const squares = x.map((value) => (value - centre) ** 2);
  const total = squares.reduce((sum, value) => sum + value, 0);
  let window = 0;
  let long = 0;
  for (let t = 0; t < n; t += 1) {
    window += (x[t] as number) - centre;
    if (t >= q) window -= (x[t - q] as number) - centre;
    if (t >= q - 1) long += window * window;
  }
  const ratio = long / (q * (n - q + 1) * (1 - q / n)) / (total / (n - 1));
  let spread = (2 * (2 * q - 1) * (q - 1)) / (3 * q);
  if (options.homoskedastic !== true) {
    spread = 0;
    for (let k = 1; k < q; k += 1) {
      let sum = 0;
      for (let t = k; t < n; t += 1) {
        sum += (squares[t] as number) * (squares[t - k] as number);
      }
      spread += 4 * (1 - k / q) ** 2 * ((n * sum) / (total * total));
    }
  }
  if (!(spread > 0)) throw invalid("too few returns differ from their mean");
  const statistic = (Math.sqrt(n) * (ratio - 1)) / Math.sqrt(spread);
  return {
    test: "variance ratio",
    statistic,
    pValue: normalP(statistic, "two-sided"),
    n,
    ratio,
  };
}

export type ForecastComparison = TestResult & {
  // The variance the paper uses can come out at 0 or less for forecasts more
  // than one step ahead. Then it is the Bartlett one.
  readonly weights: "rectangular" | "bartlett";
};

// Diebold and Mariano (1995) with the small-sample correction of Harvey,
// Leybourne and Newbold (1997). It takes the losses, squared errors for
// example, and not the errors. The statistic is positive when the candidate
// loses less, so "greater" is the claim that the candidate forecasts better.
// It compares forecasts, not models: for nested models fitted on the same
// data the normal limit does not hold.
export function dieboldMariano(
  baselineLoss: Series,
  candidateLoss: Series,
  options: {
    readonly horizon?: number;
    readonly alternative?: Alternative;
  } = {},
): ForecastComparison {
  sameLength(baselineLoss, candidateLoss, "baselineLoss", "candidateLoss");
  const a = finiteSeries(baselineLoss, "baselineLoss", 3);
  const b = finiteSeries(candidateLoss, "candidateLoss", 3);
  const h = wholeNumber(options.horizon ?? 1, "horizon", 1);
  const n = a.length;
  if (h >= n) throw invalid(`a horizon of ${h} for ${n} forecasts`);
  const gains = a.map((loss, index) => loss - (b[index] as number));
  const size = Math.max(largestSize(a), largestSize(b));
  if (isRounding(Moments.of(gains).deviation, size)) {
    throw invalid("the two losses differ by a constant, so nothing varies");
  }
  const covariances = autocovariances(gains, h - 1);
  let spread = covariances[0] as number;
  for (let k = 1; k < h; k += 1) spread += 2 * (covariances[k] as number);
  const weights = spread > 0 ? "rectangular" : "bartlett";
  if (weights === "bartlett") spread = longRunVariance(gains, h - 1);
  const correction = Math.sqrt((n + 1 - 2 * h + (h * (h - 1)) / n) / n);
  const statistic = (correction * mean(gains)) / Math.sqrt(spread / n);
  return {
    test: "Diebold-Mariano",
    statistic,
    pValue: symmetricP(
      studentT(n - 1),
      statistic,
      options.alternative ?? "two-sided",
    ),
    n,
    weights,
  };
}
