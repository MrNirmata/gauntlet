import { describe, expect, it } from "vitest";
import { HOUR_MS } from "../../src/market/interval.ts";
import { checkDataset } from "../../src/market/quality.ts";
import {
  hourlyFunding,
  type Process,
  type SyntheticMarket,
  synthesize,
} from "../../src/market/synth.ts";

const BARS_PER_YEAR = 8760;

const mean = (x: ArrayLike<number>): number =>
  Array.from(x).reduce((sum, value) => sum + value, 0) / x.length;

function variance(x: ArrayLike<number>): number {
  const centre = mean(x);
  return mean(Array.from(x, (value) => (value - centre) ** 2));
}

function correlation(x: ArrayLike<number>, y: ArrayLike<number>): number {
  const [a, b] = [mean(x), mean(y)];
  const joint = mean(
    Array.from(x, (value, i) => (value - a) * ((y[i] as number) - b)),
  );
  return joint / Math.sqrt(variance(x) * variance(y));
}

const lagged = (x: readonly number[], lag: number): number =>
  correlation(x.slice(lag), x.slice(0, -lag));

// How many standard errors the mean is from what it should be.
const z = (x: ArrayLike<number>, expected: number): number =>
  (mean(x) - expected) / Math.sqrt(variance(x) / x.length);

function make(
  process: Process,
  bars: number,
  seed = 1,
  symbols = ["A"],
  rho?: number,
): SyntheticMarket {
  return synthesize({
    process,
    bars,
    seed,
    symbols,
    ...(rho === undefined ? {} : { correlation: rho }),
  });
}

function returns(
  market: SyntheticMarket,
  kind: "log" | "simple",
  symbol = "A",
): number[] {
  const series = market.dataset.candles.get(symbol);
  if (!series) throw new Error(`no ${symbol}`);
  return Array.from(series.close, (close, bar) => {
    const ratio = close / (series.open[bar] as number);
    return kind === "log" ? Math.log(ratio) : ratio - 1;
  });
}

const NOISE = {
  kind: "noise",
  volatility: 0.6,
  alpha: 0.08,
  beta: 0.9,
  degrees: 5,
} as const;

describe("the generators", () => {
  it("gbm has its drift and volatility, and no memory", () => {
    const market = make({ kind: "gbm", drift: 1, volatility: 0.8 }, 60_000);
    const r = returns(market, "log");
    expect(Math.sqrt(variance(r) * BARS_PER_YEAR)).toBeCloseTo(0.8, 1.8);
    expect(Math.abs(z(r, (1 - 0.8 ** 2 / 2) / BARS_PER_YEAR))).toBeLessThan(3);
    expect(Math.abs(lagged(r, 1)) * Math.sqrt(r.length)).toBeLessThan(3);
    // The maximum of a Brownian path has the law of |N(0, s^2)|.
    const series = market.dataset.candles.get("A");
    const up = Array.from(
      series?.high ?? [],
      (high, bar) => Math.log(high / (series?.open[bar] as number)) ** 2,
    );
    const down = Array.from(
      series?.low ?? [],
      (low, bar) => Math.log(low / (series?.open[bar] as number)) ** 2,
    );
    const expected = 0.8 ** 2 / BARS_PER_YEAR;
    expect(mean(up) / expected).toBeCloseTo(1, 1);
    expect(mean(down) / expected).toBeCloseTo(1, 1);
  });

  it("jumps come at their rate and add their variance", () => {
    const process = {
      kind: "jump",
      drift: 0,
      volatility: 0.4,
      jumpsPerYear: 200,
      jumpMean: -0.01,
      jumpDeviation: 0.03,
    } as const;
    const market = make(process, 100_000);
    const jump = market.hidden.get("A")?.jump ?? new Float64Array();
    const expected = (200 / BARS_PER_YEAR) * jump.length;
    const hit = jump.filter((size) => size !== 0);
    expect(Math.abs(hit.length - expected)).toBeLessThan(
      4 * Math.sqrt(expected),
    );
    expect(Math.abs(z(hit, -0.01))).toBeLessThan(3.5);
    const total = Math.sqrt(0.4 ** 2 + 200 * (0.01 ** 2 + 0.03 ** 2));
    expect(market.input.synthetic?.truth.totalVolatility).toBeCloseTo(
      total,
      12,
    );
    const r = returns(market, "log");
    expect(Math.sqrt(variance(r) * BARS_PER_YEAR) / total).toBeCloseTo(1, 1);
    // The jumps are paid for in the drift: the price itself goes nowhere.
    expect(Math.abs(z(returns(market, "simple"), 0))).toBeLessThan(3);
  });

  it("garch has the autocorrelation of squares that the theory gives", () => {
    const [alpha, beta] = [0.1, 0.8];
    const market = make(
      { kind: "garch", drift: 0, volatility: 0.6, alpha, beta, degrees: 12 },
      300_000,
      4,
    );
    const r = returns(market, "log");
    expect(Math.sqrt(variance(r) * BARS_PER_YEAR) / 0.6).toBeCloseTo(1, 1);
    const squares = r.map((value) => value ** 2);
    const first =
      (alpha * (1 - alpha * beta - beta ** 2)) /
      (1 - 2 * alpha * beta - beta ** 2);
    expect(lagged(squares, 1)).toBeCloseTo(first, 1);
    expect(Math.abs(lagged(squares, 1) - first)).toBeLessThan(0.03);
    expect(
      Math.abs(lagged(squares, 5) - first * (alpha + beta) ** 4),
    ).toBeLessThan(0.03);
    // Divided by the hidden volatility, what is left is t with 12 degrees:
    // variance 1 and kurtosis 3 + 6 / 8.
    const hidden = market.hidden.get("A")?.volatility ?? [];
    const e = r.map((value, bar) => value / (hidden[bar] as number));
    expect(variance(e)).toBeCloseTo(1, 1);
    expect(Math.abs(mean(e.map((value) => value ** 4)) - 3.75)).toBeLessThan(
      0.2,
    );
  });

  it("regimes last as long as they should and have their own volatility", () => {
    const regimes = [
      { drift: 0, volatility: 0.3, meanBars: 300 },
      { drift: 0, volatility: 1.2, meanBars: 100 },
    ];
    const market = make({ kind: "regime", regimes }, 300_000, 2);
    const states = Array.from(market.hidden.get("A")?.regime ?? []);
    const r = returns(market, "log");
    const calm = states.filter((state) => state === 0).length / states.length;
    // About 750 visits to each regime.
    expect(Math.abs(calm - 0.75)).toBeLessThan(0.03);
    regimes.forEach(({ volatility }, state) => {
      const own = r.filter((_, bar) => states[bar] === state);
      expect(Math.sqrt(variance(own) * BARS_PER_YEAR) / volatility).toBeCloseTo(
        1,
        1,
      );
    });
  });

  it("the Ornstein-Uhlenbeck price halves its distance in a half-life", () => {
    const market = make(
      { kind: "ou", volatility: 0.6, halfLifeBars: 24 },
      200_000,
      3,
    );
    const x = Array.from(
      market.dataset.candles.get("A")?.close ?? [],
      (close) => Math.log(close / 100),
    );
    expect(lagged(x, 1)).toBeCloseTo(2 ** (-1 / 24), 2);
    expect(Math.abs(lagged(x, 24) - 0.5)).toBeLessThan(0.05);
    const speed = (Math.LN2 / 24) * BARS_PER_YEAR;
    expect(variance(x) / (0.6 ** 2 / (2 * speed))).toBeCloseTo(1, 1);
  });

  it("the planted momentum has its Sharpe ratio, and its signal is in the closes", () => {
    const years = 25;
    const lookback = 24;
    let total = 0;
    const seeds = [1, 2, 3];
    for (const seed of seeds) {
      const market = make(
        { kind: "momentum", volatility: 0.6, lookback, sharpe: 1.5 },
        years * BARS_PER_YEAR,
        seed,
      );
      const close =
        market.dataset.candles.get("A")?.close ?? new Float64Array();
      const signal = market.hidden.get("A")?.signal ?? new Int8Array();
      const earned: number[] = [];
      for (let bar = lookback + 1; bar < close.length; bar += 1) {
        const side = Math.sign(
          (close[bar - 1] as number) - (close[bar - 1 - lookback] as number),
        );
        if (side !== signal[bar])
          expect.unreachable(`seed ${seed}, bar ${bar}`);
        earned.push(
          side * ((close[bar] as number) / (close[bar - 1] as number) - 1),
        );
      }
      total +=
        (mean(earned) / Math.sqrt(variance(earned))) * Math.sqrt(BARS_PER_YEAR);
    }
    // The standard error of a yearly Sharpe ratio over n years is 1 / sqrt(n).
    const error = 1 / Math.sqrt(years * seeds.length);
    expect(Math.abs(total / seeds.length - 1.5)).toBeLessThan(3 * error);
  });

  it("noise has clusters and fat tails and pays no simple strategy", () => {
    const market = make(NOISE, 300_000, 7);
    const r = returns(market, "simple");
    const size = r.map(Math.abs);
    expect(lagged(size, 1)).toBeGreaterThan(0.1);
    expect(lagged(size, 24)).toBeGreaterThan(0.05);
    expect(
      mean(r.map((value) => value ** 4)) / variance(r) ** 2,
    ).toBeGreaterThan(5);
    expect(Math.abs(z(r, 0))).toBeLessThan(3);
    const close = market.dataset.candles.get("A")?.close ?? new Float64Array();
    for (const lookback of [1, 6, 24, 168]) {
      const earned = r
        .slice(lookback + 1)
        .map(
          (value, i) =>
            value *
            Math.sign((close[i + lookback] as number) - (close[i] as number)),
        );
      expect(Math.abs(z(earned, 0)), `lookback ${lookback}`).toBeLessThan(3.5);
    }
  });

  it("symbols have the correlation that was asked for, under fat tails too", () => {
    const matrix = [
      [1, 0.8, -0.3],
      [0.8, 1, 0],
      [-0.3, 0, 1],
    ];
    for (const process of [
      { kind: "gbm", drift: 0, volatility: 0.5 } as const,
      { ...NOISE, degrees: 8 },
    ]) {
      const market = synthesize({
        process,
        seed: 9,
        symbols: ["A", "B", "C"],
        bars: 60_000,
        correlation: matrix,
      });
      // Of the innovations. The returns themselves are a little less alike when
      // each symbol has a volatility of its own.
      const r = ["A", "B", "C"].map((symbol) => {
        const { volatility } = market.hidden.get(symbol) ?? { volatility: [] };
        return returns(market, "log", symbol).map(
          (value, bar) => value / (volatility[bar] as number),
        );
      });
      for (const [i, j] of [
        [0, 1],
        [0, 2],
        [1, 2],
      ] as const) {
        const seen = correlation(r[i] as number[], r[j] as number[]);
        expect(
          Math.abs(seen - (matrix[i]?.[j] as number)),
          `${process.kind} ${i} ${j}`,
        ).toBeLessThan(0.03);
      }
    }
  });
});

describe("a synthetic dataset", () => {
  it("is the same for the same seed, and one symbol does not depend on the others", () => {
    const one = make(NOISE, 500, 3);
    expect(make(NOISE, 500, 3).dataset.manifest).toEqual(one.dataset.manifest);
    expect(make(NOISE, 500, 4).dataset.manifest.files).not.toEqual(
      one.dataset.manifest.files,
    );
    const two = make(NOISE, 500, 3, ["A", "B"]);
    expect(two.dataset.candles.get("A")).toEqual(one.dataset.candles.get("A"));
    expect(two.dataset.candles.get("B")?.close).not.toEqual(
      one.dataset.candles.get("A")?.close,
    );
  });

  it("says that it is synthetic and what is in it", () => {
    const { manifest } = make(
      { kind: "momentum", volatility: 0.6, lookback: 24, sharpe: 1.5 },
      100,
      42,
      ["A", "B"],
      0.5,
    ).dataset;
    expect(manifest.source).toBe("synthetic");
    expect(manifest.synthetic).toMatchObject({
      generator: "momentum",
      seed: 42,
      params: { volatility: 0.6, lookback: 24, sharpe: 1.5, correlation: 0.5 },
      truth: { sharpe: 1.5 },
    });
  });

  it.each<Process>([
    { kind: "gbm", drift: 0, volatility: 3 },
    {
      kind: "jump",
      drift: 0,
      volatility: 0.5,
      jumpsPerYear: 500,
      jumpMean: 0,
      jumpDeviation: 0.1,
    },
    { ...NOISE, volatility: 2 },
    { kind: "ou", volatility: 0.6, halfLifeBars: 10 },
  ])("has no candle that breaks a rule: $kind", (process) => {
    const report = checkDataset(make(process, 20_000).dataset);
    expect(
      report.issues.filter(({ severity }) => severity === "error"),
    ).toEqual([]);
    expect(report.issues.filter(({ check }) => check === "gap")).toEqual([]);
  });

  it("pays funding every hour whatever the candle interval is", () => {
    const market = synthesize({
      process: NOISE,
      seed: 1,
      symbols: ["A"],
      bars: 12,
      intervalMs: 4 * HOUR_MS,
    });
    const funding = market.dataset.funding.get("A");
    expect(funding?.length).toBe(49);
    expect(
      funding?.rate.every(
        (rate, i) =>
          Math.abs(rate - hourlyFunding(funding.premium[i] as number)) < 1e-10,
      ),
    ).toBe(true);
  });

  // The documentation's formula by hand: P + clamp(0.0001 - P, 0.0005) over 8.
  it.each([
    [0, 0.0000125],
    [0.0004, 0.0000125],
    [0.0106, 0.0101 / 8],
    [-0.0106, -0.0101 / 8],
    [0.5, 0.005],
    [-0.5, -0.005],
  ])("turns a premium of %d into the hourly rate %d", (premium, rate) => {
    expect(hourlyFunding(premium)).toBeCloseTo(rate, 12);
  });

  it("refuses parameters that have no market", () => {
    const refuse = (
      process: Process,
      rho?: number,
      symbols = ["A", "B", "C"],
    ) =>
      expect(() => make(process, 10, 1, symbols, rho)).toThrowError(
        expect.objectContaining({ code: "invalid-argument" }),
      );
    refuse({ ...NOISE, alpha: 0.2, beta: 0.8 });
    refuse({ ...NOISE, degrees: 2 });
    refuse({ ...NOISE, volatility: Number.NaN });
    refuse(NOISE, -0.6);
    refuse(NOISE, 1);
    refuse(NOISE, 0, ["A", "A"]);
    refuse({
      kind: "regime",
      regimes: [{ drift: 0, volatility: 1, meanBars: 5 }],
    });
    refuse({ kind: "momentum", volatility: 0.5, lookback: 0, sharpe: 1 });
  });
});
