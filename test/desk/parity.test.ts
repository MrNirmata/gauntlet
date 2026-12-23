import { describe, expect, it } from "vitest";
import { BarHistory, StrategyWalk } from "../../src/desk/history.ts";
import type { DeskConfig, Training } from "../../src/desk/types.ts";
import type { Candle, Dataset } from "../../src/market/index.ts";
import {
  decideTargets,
  findStrategy,
  type Grid,
  gridOf,
  knownAt,
  type MarketData,
  type StrategyParams,
  walkForward,
} from "../../src/research/index.ts";
import { deskConfig, deskEvents, market, play } from "./support.ts";

const TRAINING: Training = {
  mode: "anchored",
  trainBars: 250,
  testBars: 40,
  purgeBars: 24,
};
type Studied = readonly [string, StrategyParams, Training?];
// Where the study begins, which sets the pace of a strategy that acts every
// few bars.
const FIRST_BAR = TRAINING.trainBars + TRAINING.purgeBars;
const STRATEGIES: readonly Studied[] = [
  [
    "ts-momentum",
    { lookback: 24, volatilityWindow: 72, every: 4, target: 0.004 },
  ],
  ["xs-momentum", { lookback: 48, skip: 4, volatilityWindow: 72, every: 6 }],
  ["reversal", { lookback: 12, volatilityWindow: 72, every: 3 }],
  ["funding-carry", { halfLife: 8, volatilityWindow: 72, every: 8 }],
  ["ml-ranker", { horizon: 4, model: 0 }, TRAINING],
];
const SYMBOLS = ["AAA", "BBB", "CCC", "DDD"];

// What the study decides for every bar, by the research module alone.
function studied(
  data: MarketData,
  [name, params, training]: Studied,
): (bar: number) => Record<string, number> {
  const grid = gridOf(data);
  const table = decideTargets({
    source: findStrategy(name),
    params,
    grid,
    from: FIRST_BAR,
    to: grid.length,
    ...(training === undefined
      ? {}
      : { folds: walkForward({ length: grid.length, ...training }) }),
  });
  return (bar) =>
    nonzero(
      Object.fromEntries(
        table.symbols.map((symbol, at) => [
          symbol,
          table.values[(bar - FIRST_BAR) * table.symbols.length + at] as number,
        ]),
      ),
    );
}

function settingsOf([name, params, training]: Studied): DeskConfig["strategy"] {
  return {
    name,
    params,
    firstBar: FIRST_BAR,
    ...(training === undefined ? {} : { training }),
  };
}

function nonzero(targets: Record<string, number>): Record<string, number> {
  return Object.fromEntries(
    Object.entries(targets).filter(([, weight]) => weight !== 0),
  );
}

function barOf(grid: Grid, bar: number): ReadonlyMap<string, Candle> {
  const candles = new Map<string, Candle>();
  for (const { symbol, candles: series, present } of grid.symbols) {
    if (present[bar] !== 1) continue;
    candles.set(symbol, {
      t: grid.t[bar] as number,
      open: series.open[bar] as number,
      high: series.high[bar] as number,
      low: series.low[bar] as number,
      close: series.close[bar] as number,
      volume: series.volume[bar] as number,
      trades: 1,
    });
  }
  return candles;
}

describe("the targets of the desk", () => {
  it.each(STRATEGIES.map((strategy) => ({ name: strategy[0], strategy })))(
    "are those of the study at every bar, for $name",
    async ({ strategy }) => {
      // With a trend that is there, so that a model has something to find.
      const data = market({ symbols: SYMBOLS, bars: 420, seed: 7, trend: 40 });
      const from = 300;
      const decided = studied(data, strategy);
      const { journal } = await play(data, {
        from,
        config: deskConfig({
          strategy: settingsOf(strategy),
          // Nothing takes the stage down.
          demotion: {
            level: 0.99,
            execution: { clip: 0.5, tolerance: 0.4 },
            result: { clip: 0.5, tolerance: 0.4 },
          },
        }),
      });
      const bars = await deskEvents(journal, "bar");
      expect(bars.length).toBe(420 - from);
      let wanted = 0;
      for (const bar of bars) {
        const targets = decided(bar.index);
        wanted += Object.keys(targets).length;
        expect(nonzero({ ...bar.targets }), `bar ${bar.index}`).toEqual(
          targets,
        );
      }
      expect(wanted).toBeGreaterThan(0);
    },
  );

  it("do not change when the desk starts at another bar", () => {
    const data = market({ symbols: SYMBOLS, bars: 420, seed: 8, trend: 40 });
    const grid = gridOf(data);
    for (const strategy of STRATEGIES) {
      const [name] = strategy;
      const decided = studied(data, strategy);
      // One that has walked all the way, and one that starts here.
      const old = new BarHistory(cut(data, 290));
      const source = findStrategy(name);
      const walk = new StrategyWalk(old, source, settingsOf(strategy));
      for (let bar = 290; bar < 340; bar += 1) {
        old.append({ t: grid.t[bar] as number, candles: barOf(grid, bar) });
        pay(old, data, old.end);
        const long = walk.advance();
        const fresh = new StrategyWalk(old, source, settingsOf(strategy));
        const label = `${name} at ${bar}`;
        expect(long.index, label).toBe(bar);
        expect(nonzero(Object.fromEntries(long.targets)), label).toEqual(
          decided(bar),
        );
        expect(fresh.advance(), label).toEqual(long);
      }
    }
  });

  it("are those of the study when a symbol misses candles", () => {
    const whole = market({ symbols: SYMBOLS, bars: 420, seed: 9 });
    // BBB does not trade in some bars, and starts late.
    const series = whole.candles.get("BBB");
    if (series === undefined) throw new Error("no BBB");
    const keep = Array.from(series.t.keys()).filter(
      (row) => row > 30 && row % 17 !== 0 && (row < 320 || row > 326),
    );
    const pick = (column: Float64Array) =>
      Float64Array.from(keep, (row) => column[row] as number);
    const data: MarketData = {
      ...whole,
      candles: new Map(whole.candles).set("BBB", {
        ...series,
        length: keep.length,
        t: pick(series.t),
        open: pick(series.open),
        high: pick(series.high),
        low: pick(series.low),
        close: pick(series.close),
        volume: pick(series.volume),
      }),
    };
    const grid = gridOf(data);
    const strategy = STRATEGIES[1] as Studied;
    const decided = studied(data, strategy);
    const history = new BarHistory(cut(data, 290));
    const walk = new StrategyWalk(
      history,
      findStrategy(strategy[0]),
      settingsOf(strategy),
    );
    for (let bar = 290; bar < 420; bar += 1) {
      history.append({ t: grid.t[bar] as number, candles: barOf(grid, bar) });
      pay(history, data, history.end);
      const { targets } = walk.advance();
      expect(nonzero(Object.fromEntries(targets)), `bar ${bar}`).toEqual(
        decided(bar),
      );
    }
  });
});

it("asks how a strategy that fits was trained", () => {
  const history = new BarHistory(market());
  const [plain, , , , fits] = STRATEGIES as [Studied, ...Studied[]];
  const walk =
    ([name]: Studied, settings: DeskConfig["strategy"]) =>
    () =>
      new StrategyWalk(history, findStrategy(name), settings);
  const { training: _, ...untrained } = settingsOf(fits as Studied);
  expect(walk(fits as Studied, untrained)).toThrow(/how it was trained/);
  expect(walk(plain, { ...settingsOf(plain), training: TRAINING })).toThrow(
    /nothing to train/,
  );
});

it("takes only the next bar", () => {
  const data = market({ bars: 50 });
  const grid = gridOf(data);
  const history = new BarHistory(cut(data, 40));
  const at = (bar: number) => ({
    t: grid.t[bar] as number,
    candles: barOf(grid, bar),
  });
  expect(() => history.append(at(39))).toThrow(/next bar opens/);
  expect(() => history.append({ ...at(40), candles: new Map() })).toThrow(
    /without a candle/,
  );
  expect(() =>
    history.append({ t: (at(40).t as number) + 1, candles: at(40).candles }),
  ).toThrow(/next bar opens/);
  // The candles of another bar under the time of this one.
  expect(() =>
    history.append({ t: at(41).t, candles: at(40).candles }),
  ).toThrow(/not one of this bar/);
  history.append(at(40));
  // An hour in which nothing traded at all is a hole and not an end.
  history.append(at(42));
  expect(history.length).toBe(43);
  expect(history.end).toBe((grid.t[42] as number) + grid.intervalMs);
});

function cut(data: Dataset | MarketData, bars: number): MarketData {
  const grid = gridOf(data);
  return knownAt(data, (grid.t[bars - 1] as number) + grid.intervalMs);
}

function pay(history: BarHistory, data: MarketData, until: number): void {
  for (const [symbol, { t, rate }] of data.funding) {
    const rows = Array.from(t, (time, row) => ({
      t: time,
      rate: rate[row] as number,
    }));
    history.pay(
      symbol,
      rows.filter((row) => row.t <= until),
    );
  }
}
