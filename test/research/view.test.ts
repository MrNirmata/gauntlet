import { describe, expect, it } from "vitest";
import { gridOf, knownAt } from "../../src/research/data.ts";
import {
  decideTargets,
  type StrategySource,
} from "../../src/research/decide.ts";
import { walkForward } from "../../src/research/splits.ts";
import type { MarketData, MarketView } from "../../src/research/types.ts";
import { GridView } from "../../src/research/view.ts";
import { candles, codeOf, fundingAt, market, noise, T0 } from "./helpers.ts";

const HOUR = 3_600_000;

describe("the market view", () => {
  const grid = gridOf(
    market(
      [
        candles("A", { close: [1, 2, 3, 4, 5] }),
        candles("B", { close: [10, 20, 30, 40, 50], missing: [2] }),
      ],
      [
        fundingAt("A", [
          [1, 0.001],
          [3, 0.003],
        ]),
      ],
    ),
  );

  it("throws on a candle that has not closed, for every column", () => {
    const view = new GridView(grid, 2);
    for (const read of [view.open, view.high, view.low, view.close]) {
      expect(codeOf(() => read.call(view, "A", -1))).toBe("denied");
    }
    expect(codeOf(() => view.volume("A", -1))).toBe("denied");
    expect(view.close("A")).toBe(3);
    expect(view.close("A", 2)).toBe(1);
  });

  it("says when it has not seen enough", () => {
    const view = new GridView(grid, 1);
    expect(codeOf(() => view.close("A", 2))).toBe("invalid-argument");
    expect(codeOf(() => view.closes("A", 3))).toBe("invalid-argument");
    expect([...view.closes("A", 2)]).toEqual([1, 2]);
  });

  it("acts at the close, and knows only funding that was paid by then", () => {
    const view = new GridView(grid, 0);
    expect(view.now).toBe(T0 + HOUR);
    expect(view.funding("A")).toBe(0.001);
    view.moveTo(1);
    expect(view.funding("A")).toBe(0.001);
    view.moveTo(2);
    expect(view.funding("A")).toBe(0.003);
    expect(view.funding("B")).toBeUndefined();
  });

  it("does not list a symbol without a candle and reads it as NaN", () => {
    const view = new GridView(grid, 2);
    expect(view.symbols).toEqual(["A"]);
    expect(view.close("B")).toBeNaN();
    expect(view.close("B", 1)).toBe(20);
  });

  it("gives copies, so nothing leads to the columns behind it", () => {
    const view = new GridView(grid, 2);
    const closes = view.closes("A", 2);
    expect(closes.buffer.byteLength).toBe(16);
    closes[0] = 99;
    expect(view.close("A", 1)).toBe(2);
    expect(codeOf(() => view.moveTo(1))).toBe("invalid-argument");
  });
});

describe("the data known at a time", () => {
  it("ends with the last closed candle and has no buffer that goes on", () => {
    const data = noise(3, 50);
    const known = knownAt(data, T0 + 1);
    expect(known.candles.size).toBeGreaterThan(0);
    for (const cut of [10, 49]) {
      const grid = gridOf(data);
      const time = (grid.t[cut] as number) + data.manifest.intervalMs;
      const part = knownAt(data, time);
      for (const [symbol, series] of part.candles) {
        expect(series.length, symbol).toBe(cut + 1);
        expect(series.close.buffer.byteLength).toBe(8 * (cut + 1));
        expect(series.close.at(-1)).toBe(data.candles.get(symbol)?.close[cut]);
      }
      const early = knownAt(data, time - 1);
      expect(early.candles.get("BTC")?.length).toBe(cut);
    }
  });
});

describe("running a strategy over folds", () => {
  it("hands each fit the data of its training part and nothing after it", () => {
    const seen: { from: number; to: number; bars: number }[] = [];
    const decided: number[] = [];
    const source: StrategySource = {
      name: "spy",
      describe: "",
      grid: [{}],
      create: () => ({
        name: "spy",
        params: {},
        warmup: 1,
        fit(data: MarketData, from: number, to: number) {
          seen.push({ from, to, bars: gridOf(data).length });
        },
        decide(view: MarketView) {
          decided.push(view.index);
          return new Map();
        },
      }),
    };
    const grid = gridOf(noise(1, 100));
    const folds = walkForward({
      length: 100,
      trainBars: 30,
      testBars: 25,
      purgeBars: 5,
      mode: "rolling",
    });
    decideTargets({ source, params: {}, grid, folds, from: 35, to: 100 });
    expect(seen).toEqual([
      { from: 0, to: 30, bars: 30 },
      { from: 25, to: 55, bars: 55 },
      { from: 50, to: 80, bars: 80 },
    ]);
    expect(decided).toEqual(Array.from({ length: 65 }, (_, i) => i + 35));
    expect(
      codeOf(() =>
        decideTargets({ source, params: {}, grid, from: 35, to: 100 }),
      ),
    ).toBe("invalid-argument");
  });
});
