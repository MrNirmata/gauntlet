import { memoryJournal } from "../journal/index.ts";
import type { CandleSeries } from "../market/index.ts";
import { median } from "../stats/index.ts";
import {
  calibrationSpec,
  FULL_SIZE,
  type Scenario,
  type Size,
  syntheticMarket,
} from "./calibration.ts";
import { knownAt } from "./data.ts";
import type { StrategySource } from "./decide.ts";
import { gridFrom, param } from "./parameters.ts";
import { runStudy } from "./study.ts";
import { trialLedger } from "./trials.ts";
import type {
  EvidenceBundle,
  MarketData,
  MarketView,
  Targets,
} from "./types.ts";

// The ways a backtest lies, each made on purpose, with the gate that has to
// notice. The market is noise unless the mistake needs another one.
export type Mistake = Scenario & {
  readonly gate: string;
};

type Decide = (view: MarketView) => Targets;

function source(
  name: string,
  describe: string,
  make: (value: number, data: MarketData) => Decide,
  values: readonly number[] = [1, 2, 3, 4],
): StrategySource {
  return {
    name,
    describe,
    grid: gridFrom({ value: values }),
    create: (params, data) => ({
      name,
      params,
      warmup: 50,
      decide: make(param(params, "value"), data),
    }),
  };
}

// The same size for every symbol, by the sign of a score.
function bySign(score: (view: MarketView, symbol: string) => number): Decide {
  return (view) =>
    new Map(
      view.symbols.flatMap((symbol) => {
        const side = Math.sign(score(view, symbol));
        return Number.isNaN(side) || side === 0
          ? []
          : [[symbol, (0.5 * side) / view.symbols.length] as const];
      }),
    );
}

// Columns that were computed once over the whole file, as most notebooks do.
function precomputed(
  data: MarketData,
  column: (close: Float64Array) => Float64Array,
): (view: MarketView, symbol: string) => number {
  const columns = new Map(
    [...data.candles].map(([symbol, { close }]) => [symbol, column(close)]),
  );
  return (view, symbol) => columns.get(symbol)?.[view.index] ?? Number.NaN;
}

const lookAhead = source(
  "look-ahead",
  "Holds the sign of the next bar, from a column shifted the wrong way.",
  (every, data) => {
    const score = precomputed(data, (close) =>
      close.map(
        (price, bar) =>
          Math.floor((close[bar + 2] ?? price) * 1e6) -
          Math.floor((close[bar + 1] ?? price) * 1e6),
      ),
    );
    const act = bySign(score);
    let held: Targets = new Map();
    return (view) => {
      if (view.index % every === 0) held = act(view);
      return held;
    };
  },
);

const wholeSampleScore = source(
  "whole-sample-zscore",
  "Fades prices that are far from their mean, with the mean and deviation of the whole history.",
  (threshold, data) => {
    const score = precomputed(data, (close) => {
      const logs = close.map(Math.log);
      const mean = logs.reduce((a, b) => a + b, 0) / logs.length;
      const spread = Math.sqrt(
        logs.reduce((a, b) => a + (b - mean) ** 2, 0) / logs.length,
      );
      return logs.map((value) => (mean - value) / spread);
    });
    return bySign((view, symbol) => {
      const value = score(view, symbol);
      return Math.abs(value) > threshold / 4 ? value : 0;
    });
  },
);

const holdAll = source(
  "hold",
  "Long everything, all the time.",
  (value) => (view) =>
    new Map(
      view.symbols.map((symbol) => [
        symbol,
        (0.5 + value / 100) / view.symbols.length,
      ]),
    ),
);

const followLastBar = source(
  "follow-last-bar",
  "Holds the sign of the last few bars and turns with it.",
  (bars) =>
    bySign((view, symbol) => view.close(symbol) - view.close(symbol, bars)),
);

const luckySigns = source(
  "random-signs",
  "Holds signs drawn from a hash of its parameter and the week. There is nothing in it.",
  (value) =>
    bySign((view, symbol) => {
      let hash = Math.imul(value, 0x9e3779b1) ^ Math.floor(view.index / 42);
      for (const char of symbol) {
        hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
      }
      hash = Math.imul(hash ^ (hash >>> 15), 0x2c1b3c6d);
      return ((hash ^ (hash >>> 13)) & 1) * 2 - 1;
    }),
  Array.from({ length: 200 }, (_, index) => index + 1),
);

const NOISE = {
  kind: "noise",
  volatility: 0.8,
  alpha: 0.08,
  beta: 0.9,
  degrees: 5,
} as const;

function mistake(
  gate: string,
  strategy: StrategySource,
  describe: string,
  data: (seed: number) => MarketData,
  size: Size,
  changes: Parameters<typeof calibrationSpec>[2] = {},
): Mistake {
  return {
    name: strategy.name,
    describe,
    gate,
    edge: false,
    data,
    spec: (seed) =>
      calibrationSpec(seed, size, {
        ...changes,
        strategies: [{ name: strategy.name }],
      }),
    sources: [strategy],
  };
}

const HALF = 2;

// Adds a steady drift that multiplies the price by `factor` over the bars
// given.
function drifting(
  series: CandleSeries,
  factor: number,
  bars = series.length,
): CandleSeries {
  const bend = (column: Float64Array, late: number): Float64Array =>
    column.map(
      (price, bar) =>
        price * Math.exp((Math.log(factor) * (bar + late)) / bars),
    );
  const open = bend(series.open, 0);
  const close = bend(series.close, 1);
  const ends = (bar: number): [number, number] => [
    open[bar] as number,
    close[bar] as number,
  ];
  return {
    ...series,
    open,
    close,
    // The drift moves inside a bar as well, so the range has to hold both
    // ends.
    high: bend(series.high, 1).map((value, bar) =>
      Math.max(value, ...ends(bar)),
    ),
    low: bend(series.low, 0).map((value, bar) => Math.min(value, ...ends(bar))),
  };
}

// Every second symbol falls to a tenth and is then delisted. The others
// triple, for no reason but that they are the ones still there.
function withDeadSymbols(data: MarketData): MarketData {
  const candles = new Map<string, CandleSeries>();
  for (const [index, [symbol, series]] of [...data.candles].entries()) {
    if (index % HALF === 0) {
      candles.set(symbol, drifting(series, 3));
      continue;
    }
    const life = Math.floor(series.length * (0.35 + 0.1 * index));
    const last = (series.t[life - 1] as number) + series.intervalMs;
    const only = new Map([[symbol, drifting(series, 0.1, life)]]);
    const listed = knownAt({ ...data, candles: only }, last);
    candles.set(symbol, listed.candles.get(symbol) as CandleSeries);
  }
  return { ...data, candles };
}

function withOneWinner(data: MarketData): MarketData {
  const candles = new Map(
    [...data.candles].map(([symbol, series], index) => [
      symbol,
      drifting(series, index === 1 ? 400 : 0.5),
    ]),
  );
  return { ...data, candles };
}

export function mistakes(size: Size = FULL_SIZE): readonly Mistake[] {
  const noise = (seed: number): MarketData =>
    syntheticMarket(NOISE, seed, size, 0.3);
  const quick =
    (sharpe: number) =>
    (seed: number): MarketData =>
      syntheticMarket(
        { kind: "momentum", volatility: 0.8, lookback: 1, sharpe },
        seed,
        size,
      );
  const survivors = [...noise(1).candles.keys()].filter(
    (_, index) => index % HALF === 0,
  );
  return [
    mistake(
      "leakage",
      lookAhead,
      "A signal column that is off by one bar.",
      noise,
      size,
    ),
    mistake(
      "leakage",
      wholeSampleScore,
      "A normalisation over the whole sample.",
      noise,
      size,
    ),
    {
      ...mistake(
        "universe",
        holdAll,
        "A universe of the symbols that are still listed today.",
        (seed) => withDeadSymbols(noise(seed)),
        size,
        { universe: { symbols: survivors } },
      ),
      name: "survivors",
    },
    {
      ...mistake(
        "costs",
        followLastBar,
        "A real effect of one bar, traded for free.",
        quick(2),
        size,
        {
          costs: { takerFee: 0, halfSpread: 0, impact: 0, funding: false },
        },
      ),
      name: "free-trading",
    },
    {
      ...mistake(
        "net-positive",
        followLastBar,
        "A weaker effect of one bar with costs, which are larger than it is.",
        quick(1),
        size,
      ),
      name: "ignored-costs",
    },
    {
      ...mistake(
        "deflated-sharpe",
        luckySigns,
        "The best of 200 strategies that hold random signs.",
        noise,
        size,
      ),
      name: "searched-grid",
    },
    {
      ...mistake(
        "market",
        holdAll,
        "Holding everything in a bull market.",
        (seed) =>
          syntheticMarket(
            { kind: "gbm", drift: 2, volatility: 0.6 },
            seed,
            size,
            0.8,
          ),
        size,
      ),
      name: "bull-market",
    },
    {
      ...mistake(
        "symbols",
        holdAll,
        "One symbol that went up four hundred times while the others halved.",
        (seed) =>
          withOneWinner(
            // Calm, or luck decides which way the others go.
            syntheticMarket(
              { kind: "gbm", drift: 0, volatility: 0.2 },
              seed,
              size,
              0.3,
            ),
          ),
        size,
      ),
      name: "one-winner",
    },
    {
      ...mistake(
        "capacity",
        lookAhead,
        "A fortune put through a market of small trades.",
        noise,
        size,
        { execution: { capital: 20_000_000 } },
      ),
      name: "too-large",
    },
  ];
}

export type Catch = {
  readonly mistake: string;
  readonly describe: string;
  readonly gate: string;
  readonly studies: number;
  // The gate that is there for it failed.
  readonly caught: number;
  // Some gate failed.
  readonly rejected: number;
  // What the backtest looks like to somebody who does not know.
  readonly medianSharpe: number;
};

export async function catchMistake(
  mistake: Mistake,
  options: { readonly seeds: number; readonly signal?: AbortSignal },
): Promise<Catch> {
  const { seeds, signal } = options;
  let caught = 0;
  let rejected = 0;
  const sharpes: number[] = [];
  for (let seed = 1; seed <= seeds; seed += 1) {
    const { bundles } = await runStudy({
      spec: mistake.spec(seed),
      data: mistake.data(seed),
      ledger: trialLedger(memoryJournal({ id: "mistakes" })),
      ...(mistake.sources ? { sources: mistake.sources } : {}),
      ...(signal ? { signal } : {}),
    });
    const [bundle] = bundles as [EvidenceBundle];
    const verdict = bundle.gates.find((item) => item.gate === mistake.gate);
    if (verdict?.passed === false) caught += 1;
    if (!bundle.passed) rejected += 1;
    sharpes.push(bundle.metrics.sharpe as number);
  }
  return {
    mistake: mistake.name,
    describe: mistake.describe,
    gate: mistake.gate,
    studies: seeds,
    caught,
    rejected,
    medianSharpe: median(sharpes),
  };
}
