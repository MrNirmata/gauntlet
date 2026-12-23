import { describe, expect, it } from "vitest";
import { Prng } from "../../src/base/index.ts";
import {
  annualizedSharpe,
  augmentedDickeyFuller,
  autocorrelations,
  deflatedSharpe,
  dieboldMariano,
  expectedMaxSharpe,
  kpss,
  ljungBox,
  longRunVariance,
  mertensStandardError,
  minimumTrackRecord,
  neweyWestMean,
  probabilisticSharpe,
  sharpeRatio,
  sharpeStats,
  type Trend,
  varianceRatio,
} from "../../src/stats/index.ts";
import {
  allNear,
  autoregression,
  draws,
  frequency,
  load,
  near,
} from "./support.ts";

const known = load<{
  series: Record<string, number[]>;
  neweyWest: { lag: number; standardError: number };
  ljungBox: [number, number, number][];
  adf: {
    series: string;
    trend: Trend;
    lags: number | "aic" | "bic";
    statistic: number;
    p: number;
    used: number;
    n: number;
    critical: number[];
  }[];
  kpss: {
    series: string;
    trend: "constant" | "trend";
    lags: number | null;
    statistic: number;
    p: number;
    used: number;
  }[];
  varianceRatio: {
    series: string;
    q: number;
    robust: boolean;
    ratio: number;
    statistic: number;
    p: number;
  }[];
  lossA: number[];
  lossB: number[];
  dieboldMariano: [number, number, number][];
}>("timeseries");

const series = (name: string): number[] => known.series[name] as number[];

describe("time series tests against statsmodels and arch", () => {
  it("Newey-West and Ljung-Box agree", () => {
    const { lag, standardError } = known.neweyWest;
    const estimate = neweyWestMean(series("mild"), { lag });
    near(estimate.standardError, standardError, 1e-11, "Newey-West");
    for (const [lags, statistic, p] of known.ljungBox) {
      const test = ljungBox(series("mild"), lags);
      allNear([test.statistic, test.pValue], [statistic, p], 1e-10, "Q");
    }
  });

  it("Dickey-Fuller picks the same lags and gives the same p-values", () => {
    for (const row of known.adf) {
      const label = `${row.series} ${row.trend} ${row.lags}`;
      const test = augmentedDickeyFuller(series(row.series), {
        trend: row.trend,
        lags: row.lags,
      });
      expect([test.lags, test.n], label).toEqual([row.used, row.n]);
      near(test.statistic, row.statistic, 1e-9, label);
      near(test.pValue, row.p, 1e-8, `${label} p`);
      const { onePercent, fivePercent, tenPercent } = test.critical;
      allNear(
        [onePercent, fivePercent, tenPercent],
        row.critical,
        1e-12,
        label,
      );
    }
  });

  it("KPSS agrees and says when its p-value is only a bound", () => {
    const bounds = new Set<string>();
    for (const row of known.kpss) {
      const label = `${row.series} ${row.trend} ${row.lags}`;
      const test = kpss(series(row.series), {
        trend: row.trend,
        ...(row.lags === null ? {} : { lags: row.lags }),
      });
      expect(test.lags, label).toBe(row.used);
      near(test.statistic, row.statistic, 1e-10, label);
      near(test.pValue, row.p, 1e-10, `${label} p`);
      const expected =
        row.p === 0.01 ? "at-most" : row.p === 0.1 ? "at-least" : "exact";
      expect(test.bound, label).toBe(expected);
      bounds.add(test.bound);
    }
    expect(bounds.size).toBe(3);
  });

  it("the variance ratio agrees, robust and not", () => {
    for (const row of known.varianceRatio) {
      const label = `${row.series} q ${row.q}`;
      const test = varianceRatio(series(row.series), row.q, {
        homoskedastic: !row.robust,
      });
      allNear(
        [test.ratio, test.statistic, test.pValue],
        [row.ratio, row.statistic, row.p],
        1e-9,
        label,
      );
    }
  });

  it("Diebold-Mariano agrees with a direct version of the formula", () => {
    for (const [horizon, statistic, p] of known.dieboldMariano) {
      const test = dieboldMariano(known.lossA, known.lossB, { horizon });
      expect(test.weights).toBe("rectangular");
      allNear([test.statistic, test.pValue], [statistic, p], 1e-10, "DM");
    }
    const better = dieboldMariano(
      known.lossA,
      known.lossA.map((loss, index) => loss / 2 - (index % 2) / 100),
      { alternative: "greater" },
    );
    expect(better.pValue).toBeLessThan(0.01);
  });

  it("Diebold-Mariano falls back when the variance estimate is negative", () => {
    // Losses that alternate have a lag 1 covariance of about minus the
    // variance.
    const flip = draws(40, (index) => (index % 2) + index / 1000);
    const test = dieboldMariano(
      flip,
      flip.map(() => 0),
      { horizon: 2 },
    );
    expect(test.weights).toBe("bartlett");
    expect(Number.isFinite(test.statistic)).toBe(true);
  });

  it("series with nothing to test are refused", () => {
    const flat = draws(50, () => 3);
    expect(() => augmentedDickeyFuller(flat)).toThrow("constant");
    expect(() => kpss(flat)).toThrow("constant");
    expect(() => varianceRatio(flat, 2)).toThrow("do not vary");
    expect(() => autocorrelations(flat, 2)).toThrow("constant");
    expect(() => varianceRatio([1, 2, 3, 4], 3)).toThrow("windows of 3");
    expect(() => dieboldMariano([1, 2, 3], [0, 1, 2])).toThrow("constant");
  });
});

describe("the Sharpe ratio", () => {
  it("lag 0 is Mertens' formula, and normal returns give Lo's", () => {
    const prng = new Prng(41);
    const returns = draws(500, () => 0.1 + prng.normal() + prng.exponential());
    const stats = sharpeStats(returns);
    const { standardError } = sharpeRatio(returns, { lag: 0 });
    // The two differ by n against n - 1 in the variance.
    near(standardError, mertensStandardError(stats), 0.002, "Mertens");
    const gaussian = { sharpe: 0.3, n: 200, skewness: 0, kurtosis: 3 };
    near(
      mertensStandardError(gaussian),
      Math.sqrt((1 + 0.3 ** 2 / 2) / 200),
      1e-14,
      "Lo",
    );
  });

  it("the interval covers with skewed and with autocorrelated returns", () => {
    const prng = new Prng(42);
    // Exponential returns less 0.8: mean 0.2, deviation 1.
    const skewed = frequency(1500, () => {
      const returns = draws(400, () => prng.exponential() - 0.8);
      const { low, high } = sharpeRatio(returns, { lag: 0 });
      return low <= 0.2 && 0.2 <= high;
    });
    expect(Math.abs(skewed.share - 0.95)).toBeLessThan(0.025);
    const truth = 0.2 * Math.sqrt(1 - 0.5 ** 2);
    const covered = (options: { readonly lag?: number }): number =>
      frequency(800, () => {
        const returns = autoregression(1000, 0.5, prng).map((x) => x + 0.2);
        const { low, high } = sharpeRatio(returns, options);
        return low <= truth && truth <= high;
      }).share;
    expect(covered({ lag: 12 })).toBeGreaterThan(0.9);
    expect(covered({ lag: 0 })).toBeLessThan(0.8);
  });

  it("annualizing uses the square root of time only without correlation", () => {
    const prng = new Prng(43);
    const returns = autoregression(20_000, 0.3, prng).map((x) => x + 0.05);
    const plain = annualizedSharpe(returns, 252, { lag: 0 });
    near(plain.factor, Math.sqrt(252), 1e-14, "square root of time");
    // For an AR(1) the variance of a long sum is (1 + phi) / (1 - phi) times
    // that of independent returns.
    const adjusted = annualizedSharpe(returns, 252, { lag: 12 });
    near(adjusted.factor / plain.factor, Math.sqrt(0.7 / 1.3), 0.05, "ratio");
  });

  it("the minimum track record matches the published examples", () => {
    // Bailey and Lopez de Prado (2012): a yearly ratio of 2 against 1 at 95%
    // takes 2.73 years of daily normal returns, 2.83 of weekly ones, and 3.24
    // of monthly ones.
    for (const [periods, years] of [
      [252, 2.73],
      [52, 2.83],
      [12, 3.24],
    ] as const) {
      const root = Math.sqrt(periods);
      const normalReturns = { sharpe: 2 / root, skewness: 0, kurtosis: 3 };
      const n = minimumTrackRecord(normalReturns, 1 / root);
      expect(n / periods).toBeCloseTo(years, 2);
      // One period fewer is not enough.
      const reached = (length: number): number =>
        probabilisticSharpe({ ...normalReturns, n: length }, 1 / root);
      expect(reached(Math.ceil(n))).toBeGreaterThanOrEqual(0.95);
      expect(reached(Math.ceil(n) - 1)).toBeLessThan(0.95);
    }
    const poor = { sharpe: 0.01, skewness: 0, kurtosis: 3 };
    expect(minimumTrackRecord(poor, 0.02)).toBe(Infinity);
  });

  it("the deflated ratio matches the published example", () => {
    // Bailey and Lopez de Prado (2014), numerical example: 100 trials, a
    // variance of 1/2 over the yearly ratios, a winner at 2.5 a year over
    // 1250 days with skewness -3 and kurtosis 10. They print a threshold of
    // 0.1132 a day and a probability of 0.9004, and 0.9505 for 46 trials.
    const stats = {
      sharpe: 2.5 / Math.sqrt(250),
      n: 1250,
      skewness: -3,
      kurtosis: 10,
    };
    const result = deflatedSharpe(stats, 100, 0.5 / 250);
    expect(result.threshold).toBeCloseTo(0.1132, 4);
    expect(result.probability).toBeCloseTo(0.9004, 4);
    expect(deflatedSharpe(stats, 46, 0.5 / 250).probability).toBeCloseTo(
      0.9505,
      4,
    );
    // And 0.9505 after 88 trials had the returns been normal.
    const gaussian = { ...stats, skewness: 0, kurtosis: 3 };
    const { probability } = deflatedSharpe(gaussian, 88, 0.5 / 250);
    expect(probability).toBeCloseTo(0.9505, 4);
    const alone = deflatedSharpe(stats, 1, 0.002).probability;
    expect(alone).toBe(probabilisticSharpe(stats));
  });

  it("the expected maximum is what the best of many normals averages", () => {
    const prng = new Prng(44);
    const rounds = 4000;
    let sum = 0;
    for (let round = 0; round < rounds; round += 1) {
      sum += Math.max(...draws(50, () => prng.normal()));
    }
    near(expectedMaxSharpe(50, 1), sum / rounds, 0.02, "best of 50");
  });

  it("returns with no ratio are refused", () => {
    expect(() => sharpeStats([0, 0, 0, 0])).toThrow("do not vary");
    expect(() => expectedMaxSharpe(0, 1)).toThrow("positive");
    expect(() =>
      probabilisticSharpe({ sharpe: 1, n: 10, skewness: 9, kurtosis: 1 }),
    ).toThrow("no distribution");
  });
});

describe("rejection rates by simulation", () => {
  it("the unit root and variance ratio tests reject as often as they say", () => {
    const prng = new Prng(45);
    const walk = frequency(1200, () => {
      let level = 0;
      const path = draws(200, () => {
        level += prng.normal();
        return level;
      });
      return augmentedDickeyFuller(path, { lags: 1 }).pValue <= 0.05;
    });
    expect(Math.abs(walk.share - 0.05)).toBeLessThan(walk.slack(0.05));
    const noise = frequency(1500, () => {
      let level = 1;
      // Volatility that wanders, which the plain standard error gets wrong.
      const returns = draws(600, () => {
        level = 0.9 * level + 0.1 * Math.abs(prng.normal());
        return level * prng.normal();
      });
      return varianceRatio(returns, 4).pValue <= 0.05;
    });
    expect(Math.abs(noise.share - 0.05)).toBeLessThan(noise.slack(0.05));
  });

  it("the long-run variance of an AR(1) is near its true value", () => {
    const prng = new Prng(46);
    const x = autoregression(100_000, 0.5, prng);
    near(longRunVariance(x, 60), 4, 0.06, "long-run variance");
  });
});
