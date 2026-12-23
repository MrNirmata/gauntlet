import { describe, expect, it } from "vitest";
import { Prng } from "../../src/base/prng.ts";
import { closeTime, gridOf } from "../../src/research/data.ts";
import type { StrategySource } from "../../src/research/decide.ts";
import {
  crossSectionalRanks,
  fractionalDifference,
  fundingCarry,
  logReturns,
  realizedVolatility,
  relativeVolume,
  trailingZScore,
  VOLATILITY_ESTIMATORS,
} from "../../src/research/features.ts";
import {
  horizonLabels,
  tripleBarrierLabels,
} from "../../src/research/labels.ts";
import {
  ALTERATIONS,
  alterFuture,
  featureLeakage,
  type LabelColumns,
  labelLeakage,
  strategyLeakage,
} from "../../src/research/leakage.ts";
import { walkForward } from "../../src/research/splits.ts";
import { STRATEGIES } from "../../src/research/strategies.ts";
import type { MarketData, MarketView } from "../../src/research/types.ts";
import { noise } from "./helpers.ts";

const data = noise(11, 700);
const grid = gridOf(data);
const folds = walkForward({
  length: 700,
  trainBars: 400,
  testBars: 100,
  purgeBars: 20,
  mode: "anchored",
});
const prng = (): Prng => new Prng(5);

function check(source: StrategySource, cuts = 4) {
  return strategyLeakage(
    { source, params: source.grid[0] ?? {}, grid, folds, from: 420, to: 700 },
    { prng: prng(), cuts },
  );
}

function bySymbol(
  compute: (values: Float64Array, market: MarketData) => Float64Array,
) {
  return (market: MarketData) =>
    new Map(
      [...market.candles].map(([symbol, { close }]) => [
        symbol,
        compute(close, market),
      ]),
    );
}

function strategy(
  name: string,
  make: (market: MarketData) => {
    fit?: (known: MarketData) => void;
    weight: (view: MarketView) => number;
  },
): StrategySource {
  return {
    name,
    describe: "",
    grid: [{}],
    create(_, market) {
      const made = make(market);
      return {
        name,
        params: {},
        warmup: 10,
        ...(made.fit ? { fit: made.fit } : {}),
        decide: (view) => new Map([["BTC", made.weight(view)]]),
      };
    },
  };
}

const closesOf = (market: MarketData): Float64Array =>
  market.candles.get("BTC")?.close as Float64Array;
const average = (values: Float64Array): number =>
  values.reduce((a, b) => a + b, 0) / values.length;

describe("altering the future", () => {
  it("leaves every candle that had closed as it was, and changes the rest", () => {
    const cut = 300;
    for (const alteration of ALTERATIONS) {
      const time = closeTime(grid, cut);
      const other = alterFuture(data, time, alteration, prng());
      for (const [symbol, series] of data.candles) {
        const altered = other.candles.get(symbol);
        expect(altered?.close.slice(0, cut + 1)).toEqual(
          series.close.slice(0, cut + 1),
        );
        expect(altered?.close[cut + 1]).not.toBe(series.close[cut + 1]);
        for (let bar = cut + 1; bar < (altered?.length ?? 0); bar += 1) {
          const high = altered?.high[bar] as number;
          const low = altered?.low[bar] as number;
          expect(high).toBeGreaterThanOrEqual(altered?.close[bar] as number);
          expect(low).toBeLessThanOrEqual(altered?.open[bar] as number);
        }
      }
    }
  });
});

describe("the leakage test of strategies", () => {
  it.each(STRATEGIES.map((source) => [source.name, source] as const))(
    "finds nothing in %s",
    (_, source) => {
      const report = check(source);
      expect(report.leaks).toEqual([]);
      expect(report.clean).toBe(true);
      expect(report.compared).toBeGreaterThan(1000);
    },
  );

  const leaks: [string, StrategySource][] = [
    [
      "a column computed over the whole history",
      strategy("whole", (market) => {
        const centre = average(closesOf(market));
        return { weight: (view) => (view.close("BTC") > centre ? -1 : 1) };
      }),
    ],
    [
      "a column that is one bar ahead",
      strategy("shifted", (market) => {
        const close = closesOf(market);
        return {
          weight: (view) =>
            Math.sign((close[view.index + 1] ?? 0) - view.close("BTC")),
        };
      }),
    ],
    [
      "a fit that ignores the data it is given",
      strategy("fit", (market) => {
        let centre = 0;
        return {
          fit: () => {
            centre = average(closesOf(market));
          },
          weight: (view) => (view.close("BTC") > centre ? -1 : 1),
        };
      }),
    ],
    [
      "a size that depends on how long the history is",
      strategy("length", (market) => ({
        weight: (view) => view.index / closesOf(market).length,
      })),
    ],
    [
      "a strategy that fails without the future",
      strategy("needs", (market) => ({
        weight: (view) => {
          if (view.index + 1 >= closesOf(market).length) {
            if (closesOf(market).length < 700) throw new Error("no next bar");
          }
          return 1;
        },
      })),
    ],
  ];
  it.each(leaks)("catches %s", (_, source) => {
    const report = check(source, 6);
    expect(report.clean).toBe(false);
    expect(report.leaks[0]?.alteration).not.toBe("none");
  });

  it("names the bar of the leak: the cut itself for a peek of one bar", () => {
    const source = strategy("shifted", (market) => {
      const close = closesOf(market);
      return {
        weight: (view) => (close[view.index + 1] ?? 0) / 1e4,
      };
    });
    for (const leak of check(source).leaks) expect(leak.bar).toBe(leak.cut);
  });

  it("does not call a strategy clean that decides by chance", () => {
    let state = 0;
    const report = check(
      strategy("random", () => ({
        weight: () => {
          state += 1;
          return (state % 11) / 11;
        },
      })),
    );
    expect(report.clean).toBe(false);
    expect(report.leaks[0]?.alteration).toBe("none");
  });

  it("does not notice a peek into a bar that no cut falls on", () => {
    // The limit of the method: it samples. A leak in one bar of 280 is found
    // by luck, and more cuts make the luck better.
    const rare = (at: number) =>
      strategy("rare", (market) => ({
        weight: (view) =>
          view.index === at ? (closesOf(market)[at + 1] ?? 0) / 1e4 : 0,
      }));
    const found = Array.from({ length: 28 }, (_, i) =>
      check(rare(421 + i * 10), 2),
    ).filter((report) => !report.clean).length;
    expect(found).toBeLessThan(5);
    expect(check(rare(500), 278).clean).toBe(false);
  });
});

describe("the leakage test of features", () => {
  const features: Record<
    string,
    (market: MarketData) => Map<string, Float64Array>
  > = {
    zscore: bySymbol((close) => trailingZScore(logReturns(close), 48)),
    fractional: bySymbol((close) => fractionalDifference(close, 0.4, 30)),
    volume: (market) =>
      new Map(
        [...market.candles].map(([symbol, { volume }]) => [
          symbol,
          relativeVolume(volume, 24),
        ]),
      ),
    carry: (market) =>
      new Map(
        gridOf(market).symbols.map((item) => [
          item.symbol,
          fundingCarry(item, 24),
        ]),
      ),
    ranks: (market) => {
      const { symbols } = gridOf(market);
      const ranks = crossSectionalRanks(
        symbols.map((item) => logReturns(item.candles.close)),
      );
      return new Map(
        symbols.map(({ symbol }, i) => [symbol, ranks[i] as Float64Array]),
      );
    },
    ...Object.fromEntries(
      VOLATILITY_ESTIMATORS.map((name) => [
        name,
        (market: MarketData) =>
          new Map(
            [...market.candles].map(([symbol, series]) => [
              symbol,
              realizedVolatility(series, name, 24),
            ]),
          ),
      ]),
    ),
  };
  it.each(Object.entries(features))("finds nothing in %s", (_, compute) => {
    const report = featureLeakage(compute, data, { prng: prng(), cuts: 4 });
    expect(report.leaks).toEqual([]);
  });

  it("catches a z-score over the whole column", () => {
    const report = featureLeakage(
      bySymbol((close) => {
        const centre = average(close);
        const spread = Math.sqrt(average(close.map((v) => (v - centre) ** 2)));
        return close.map((value) => (value - centre) / spread);
      }),
      data,
      { prng: prng() },
    );
    expect(report.clean).toBe(false);
    expect(report.leaks[0]?.bar).toBe(0);
  });

  it("catches a centred moving average", () => {
    const report = featureLeakage(
      bySymbol((close) =>
        close.map((_, bar) =>
          average(close.slice(Math.max(0, bar - 2), bar + 3)),
        ),
      ),
      data,
      { prng: prng() },
    );
    expect(report.clean).toBe(false);
    // Two bars ahead shows two bars before the cut at the earliest.
    for (const leak of report.leaks) {
      expect(leak.cut - leak.bar).toBeLessThanOrEqual(1);
    }
  });
});

describe("the leakage test of labels", () => {
  const compute =
    (make: (market: MarketData, symbol: string) => LabelColumns) =>
    (market: MarketData) =>
      new Map(
        [...market.candles.keys()].map((symbol) => [
          symbol,
          make(market, symbol),
        ]),
      );
  const series = (market: MarketData, symbol: string) => {
    const found = market.candles.get(symbol);
    if (!found) throw new Error(symbol);
    return found;
  };

  it("finds that labels end when they say", () => {
    for (const make of [
      (market: MarketData, symbol: string) =>
        horizonLabels(series(market, symbol), 12),
      (market: MarketData, symbol: string) =>
        tripleBarrierLabels(series(market, symbol), {
          volatility: realizedVolatility(
            series(market, symbol),
            "close-close",
            24,
          ),
          profit: 1,
          stop: 1,
          horizon: 12,
        }),
    ]) {
      const report = labelLeakage(compute(make), data, { prng: prng() });
      expect(report.leaks).toEqual([]);
      expect(report.compared).toBeGreaterThan(1000);
    }
  });

  it("catches a label that says it ends one bar early", () => {
    const report = labelLeakage(
      compute((market, symbol) => {
        const labels = horizonLabels(series(market, symbol), 12);
        return { ...labels, end: labels.end.map((bar) => bar - 1) };
      }),
      data,
      { prng: prng() },
    );
    expect(report.clean).toBe(false);
  });
});
