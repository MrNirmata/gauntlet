import { describe, expect, it } from "vitest";
import { synthesize } from "../../src/market/index.ts";
import { gridOf } from "../../src/research/data.ts";
import {
  decideTargets,
  type StrategySource,
} from "../../src/research/decide.ts";
import {
  gridFrom,
  neighbours,
  withAxes,
} from "../../src/research/parameters.ts";
import { walkForward } from "../../src/research/splits.ts";
import { findStrategy, STRATEGIES } from "../../src/research/strategies.ts";
import type { MarketData } from "../../src/research/types.ts";
import { candles, codeOf, fundingAt, market, noise } from "./helpers.ts";

const strategy = (name: string): StrategySource =>
  findStrategy(name, STRATEGIES);

function weights(
  data: MarketData,
  name: string,
  params: Record<string, number>,
): Map<string, number> {
  const grid = gridOf(data);
  const { values, symbols } = decideTargets({
    source: strategy(name),
    params,
    grid,
    from: 0,
    to: grid.length,
  });
  const last = values.subarray(-symbols.length);
  return new Map(symbols.map((symbol, i) => [symbol, last[i] as number]));
}

// Prices that go up or down by a steady rate, with a wobble so that they have
// a volatility.
function trending(rates: Readonly<Record<string, number>>, bars = 200) {
  return Object.entries(rates).map(([symbol, rate]) =>
    candles(symbol, {
      close: Array.from(
        { length: bars },
        (_, bar) => 100 * Math.exp(rate * bar + (bar % 2) * 0.004),
      ),
    }),
  );
}

describe("parameter grids", () => {
  it("are every combination, and neighbours differ by one step on one axis", () => {
    const grid = gridFrom({ a: [1, 2, 4], b: [10, 20] });
    expect(grid).toHaveLength(6);
    expect(neighbours(grid, { a: 1, b: 10 })).toEqual([
      { a: 1, b: 20 },
      { a: 2, b: 10 },
    ]);
    expect(neighbours(grid, { a: 2, b: 20 })).toHaveLength(3);
  });

  it("refuse a value twice, an unknown axis, and a search", () => {
    expect(codeOf(() => gridFrom({ a: [1, 1] }))).toBe("invalid-config");
    const source = strategy("reversal");
    expect(codeOf(() => withAxes(source, { speed: [1] }))).toBe(
      "invalid-config",
    );
    const many = Array.from({ length: 100 }, (_, i) => i);
    expect(codeOf(() => gridFrom({ a: many, b: many }))).toBe("limit-exceeded");
    expect(withAxes(source, { lookback: [3] }).grid).toHaveLength(2);
  });
});

describe("the strategies", () => {
  const data = market(
    trending({ A: 0.002, B: 0.001, C: 0, D: -0.001, E: -0.002, F: 0.0005 }),
  );
  const base = { every: 1, volatilityWindow: 48 };

  it("time-series momentum follows the sign of each symbol and sizes by volatility", () => {
    const found = weights(data, "ts-momentum", {
      ...base,
      lookback: 24,
      target: 0.002,
    });
    expect(found.get("A")).toBeGreaterThan(0);
    expect(found.get("E")).toBeLessThan(0);
    const twice = weights(data, "ts-momentum", {
      ...base,
      lookback: 24,
      target: 0.004,
    });
    expect(twice.get("A")).toBeCloseTo(2 * (found.get("A") as number), 12);
  });

  it("cross-sectional momentum is long the best third and short the worst", () => {
    const found = weights(data, "xs-momentum", {
      ...base,
      lookback: 24,
      skip: 0,
    });
    const long = [...found].filter(([, w]) => w > 0).map(([s]) => s);
    const short = [...found].filter(([, w]) => w < 0).map(([s]) => s);
    expect(long).toEqual(["A", "B"]);
    expect(short).toEqual(["D", "E"]);
    const sum = [...found.values()].reduce((a, b) => a + b, 0);
    expect(sum).toBeCloseTo(0, 12);
  });

  it("reversal takes the other side", () => {
    const found = weights(data, "reversal", { ...base, lookback: 24 });
    expect(found.get("A")).toBeLessThan(0);
    expect(found.get("E")).toBeGreaterThan(0);
  });

  it("carry is short the symbols whose longs pay", () => {
    const names = ["A", "B", "C"];
    const hours = Array.from({ length: 200 }, (_, hour) => hour);
    const found = weights(
      market(
        trending({ A: 0, B: 0, C: 0 }),
        names.map((name, i) =>
          fundingAt(
            name,
            hours.map((hour) => [hour, (i - 1) * 1e-4]),
          ),
        ),
      ),
      "funding-carry",
      { ...base, halfLife: 8 },
    );
    expect(found.get("A")).toBeGreaterThan(0);
    expect(found.get("B")).toBe(0);
    expect(found.get("C")).toBeLessThan(0);
  });

  it("hold what they hold between two decisions", () => {
    const grid = gridOf(noise(1, 400));
    const { values, symbols } = decideTargets({
      source: strategy("xs-momentum"),
      params: { every: 24, lookback: 48, skip: 0, volatilityWindow: 48 },
      grid,
      from: 100,
      to: 400,
    });
    let changes = 0;
    for (let row = 1; row < 300; row += 1) {
      const now = values.subarray(
        row * symbols.length,
        (row + 1) * symbols.length,
      );
      const before = values.subarray(
        (row - 1) * symbols.length,
        row * symbols.length,
      );
      if (now.some((value, i) => value !== before[i])) changes += 1;
    }
    expect(changes).toBeGreaterThan(5);
    expect(changes).toBeLessThanOrEqual(13);
  });
});

describe("the ranker", () => {
  const share = (data: MarketData, model: number): number => {
    const grid = gridOf(data);
    const folds = walkForward({
      length: grid.length,
      trainBars: 1000,
      testBars: 500,
      purgeBars: 24,
      mode: "anchored",
    });
    const { values } = decideTargets({
      source: strategy("ml-ranker"),
      params: { horizon: 12, model },
      grid,
      folds,
      from: 1024,
      to: grid.length,
    });
    return values.filter((value) => value !== 0).length / values.length;
  };
  const names = ["A", "B", "C", "D", "E", "F"];

  it("mostly stays flat on noise, where its model does not beat the naive one", () => {
    const shares = [1, 2, 3, 4, 5, 6].map((seed) =>
      share(noise(seed, 3000, names), 0),
    );
    const mean = shares.reduce((a, b) => a + b, 0) / shares.length;
    expect(mean).toBeLessThan(0.2);
  });

  it("trades when there is something to learn", () => {
    for (const model of [0, 1]) {
      const { dataset } = synthesize({
        process: {
          kind: "momentum",
          volatility: 0.8,
          lookback: 48,
          sharpe: 25,
        },
        seed: 1,
        symbols: names,
        bars: 3000,
      });
      expect(share(dataset, model), `model ${model}`).toBeGreaterThan(0.3);
    }
  });
});
