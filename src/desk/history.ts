import { GauntletError } from "../base/errors.ts";
import type {
  Candle,
  CandleSeries,
  DatasetManifest,
  FundingRate,
  FundingSeries,
} from "../market/index.ts";
import {
  type Grid,
  GridView,
  gridOf,
  knownAt,
  type MarketData,
  type Strategy,
  type StrategyParams,
  type StrategySource,
  type Targets,
  walkForward,
} from "../research/index.ts";
import type { DeskConfig, Training } from "./types.ts";

// Columns with room at the end, so that a bar costs what a bar costs.
class Table {
  length = 0;
  readonly #columns: Float64Array[];

  constructor(first: readonly Float64Array[]) {
    this.length = first[0]?.length ?? 0;
    this.#columns = first.map((column) => column.slice());
  }

  push(row: readonly number[]): void {
    const room = this.#columns[0]?.length ?? 0;
    if (this.length === room) {
      this.#columns.forEach((column, at) => {
        const larger = new Float64Array(Math.max(64, room * 2));
        larger.set(column);
        this.#columns[at] = larger;
      });
    }
    row.forEach((value, at) => {
      (this.#columns[at] as Float64Array)[this.length] = value;
    });
    this.length += 1;
  }

  column(at: number): Float64Array {
    return (this.#columns[at] as Float64Array).subarray(0, this.length);
  }

  get last(): number {
    return this.length === 0
      ? Number.NEGATIVE_INFINITY
      : (this.column(0)[this.length - 1] as number);
  }
}

export type ClosedBar = {
  // Open time.
  readonly t: number;
  readonly candles: ReadonlyMap<string, Candle>;
};

// Every candle that has closed, from the first one of the study on. It only
// grows. The grid over it is made by the code that makes the one of a study,
// so a bar has the same number here as there.
export class BarHistory {
  readonly intervalMs: number;
  readonly symbols: readonly string[];
  readonly #manifest: DatasetManifest;
  readonly #candles = new Map<string, Table>();
  readonly #funding = new Map<string, Table>();
  #grid: Grid | undefined;
  #end: number;

  constructor(seed: MarketData) {
    this.#manifest = seed.manifest;
    this.intervalMs = seed.manifest.intervalMs;
    this.symbols = [...seed.candles.keys()];
    for (const [symbol, series] of seed.candles) {
      const { t, open, high, low, close, volume } = series;
      this.#candles.set(symbol, new Table([t, open, high, low, close, volume]));
      const paid = seed.funding.get(symbol);
      this.#funding.set(
        symbol,
        new Table(
          paid
            ? [paid.t, paid.rate]
            : [new Float64Array(0), new Float64Array(0)],
        ),
      );
    }
    const last = Math.max(...[...this.#candles.values()].map((x) => x.last));
    if (!Number.isFinite(last)) {
      throw new GauntletError("invalid-argument", "a history needs a candle");
    }
    this.#end = last + this.intervalMs;
  }

  // When the last bar closed.
  get end(): number {
    return this.#end;
  }

  get length(): number {
    return this.grid.length;
  }

  // The next bar. A symbol that did not trade in it is left out of the map, and
  // bars in which nothing traded are passed over.
  append(bar: ClosedBar): void {
    const ahead = (bar.t - this.#end) / this.intervalMs;
    if (!Number.isInteger(ahead) || ahead < 0) {
      throw new GauntletError(
        "invalid-argument",
        `the next bar opens at ${this.#end}, not at ${bar.t}`,
      );
    }
    if (bar.candles.size === 0) {
      throw new GauntletError("invalid-argument", "a bar without a candle");
    }
    for (const [symbol, candle] of bar.candles) {
      const table = this.#candles.get(symbol);
      if (table === undefined || candle.t !== bar.t) {
        throw new GauntletError(
          "invalid-argument",
          `a candle of ${symbol} at ${candle.t} is not one of this bar`,
        );
      }
      const { t, open, high, low, close, volume } = candle;
      table.push([t, open, high, low, close, volume]);
    }
    this.#end = bar.t + this.intervalMs;
    this.#grid = undefined;
  }

  // Payments that were made. One that is known already is passed over.
  pay(symbol: string, rates: readonly Pick<FundingRate, "t" | "rate">[]): void {
    const table = this.#funding.get(symbol);
    if (table === undefined) {
      throw new GauntletError("not-found", `no symbol ${symbol}`);
    }
    for (const { t, rate } of rates) {
      if (t <= table.last) continue;
      table.push([t, rate]);
      this.#grid = undefined;
    }
  }

  get data(): MarketData {
    const candles = new Map<string, CandleSeries>();
    const funding = new Map<string, FundingSeries>();
    for (const [symbol, table] of this.#candles) {
      if (table.length === 0) continue;
      candles.set(symbol, {
        symbol,
        intervalMs: this.intervalMs,
        length: table.length,
        t: table.column(0),
        open: table.column(1),
        high: table.column(2),
        low: table.column(3),
        close: table.column(4),
        volume: table.column(5),
      });
      const paid = this.#funding.get(symbol);
      if (paid === undefined || paid.length === 0) continue;
      funding.set(symbol, {
        symbol,
        length: paid.length,
        t: paid.column(0),
        rate: paid.column(1),
      });
    }
    return { candles, funding, manifest: this.#manifest };
  }

  get grid(): Grid {
    this.#grid ??= gridOf(this.data);
    return this.#grid;
  }

  // What the market traded in the last bar, in quote currency.
  traded(symbol: string): number {
    const table = this.#candles.get(symbol);
    if (table === undefined || table.last + this.intervalMs !== this.#end) {
      return 0;
    }
    const row = table.length - 1;
    return (table.column(5)[row] as number) * (table.column(4)[row] as number);
  }

  // Time of the last payment that is known. Undefined for a symbol that never
  // had one.
  lastPaid(symbol: string): number | undefined {
    const table = this.#funding.get(symbol);
    return table === undefined || table.length === 0 ? undefined : table.last;
  }

  // Funding paid after `from` and up to `to`.
  paid(symbol: string, from: number, to: number): number {
    const table = this.#funding.get(symbol);
    let rate = 0;
    if (table === undefined) return rate;
    const times = table.column(0);
    for (let row = table.length - 1; row >= 0; row -= 1) {
      const t = times[row] as number;
      if (t <= from) break;
      if (t <= to) rate += table.column(1)[row] as number;
    }
    return rate;
  }
}

export type Decided = {
  readonly index: number;
  readonly targets: Targets;
  // The last close and funding rate the strategy could see.
  readonly closes: Readonly<Record<string, number>>;
  readonly funding: Readonly<Record<string, number>>;
};

// Takes a strategy over every bar in order, as decideTargets of the research
// module does: the same first bar, one instance from start to end, and a new
// one for each fold when it fits. A strategy that remembers something has then
// seen the same, and a restart gets there by walking again.
export class StrategyWalk {
  readonly #history: BarHistory;
  readonly #source: StrategySource;
  readonly #params: StrategyParams;
  readonly #firstBar: number;
  readonly #training: Training | undefined;
  #strategy: Strategy;
  // First bar the strategy may decide on, and the next one it will see.
  #next: number;
  #fold = -1;
  #decided: Decided | undefined;

  constructor(
    history: BarHistory,
    source: StrategySource,
    { params, firstBar, training }: DeskConfig["strategy"],
  ) {
    this.#history = history;
    this.#source = source;
    this.#params = params;
    this.#firstBar = firstBar;
    this.#training = training;
    this.#strategy = source.create(params, history.data);
    this.#next = Math.max(firstBar, this.#strategy.warmup - 1);
    const fits = this.#strategy.fit !== undefined;
    if (fits !== (training !== undefined)) {
      throw new GauntletError(
        "invalid-config",
        fits
          ? `${source.name} fits, so the configuration says how it was trained`
          : `${source.name} has nothing to train`,
      );
    }
  }

  // Up to the last bar of the history.
  advance(): Decided {
    const { grid } = this.#history;
    const last = grid.length - 1;
    if (this.#decided?.index === last) return this.#decided;
    if (this.#training) this.#train(grid, last, this.#training);
    let targets: Targets = new Map();
    const view = new GridView(grid, Math.min(this.#next, last));
    for (; this.#next <= last; this.#next += 1) {
      if (view.index < this.#next) view.moveTo(this.#next);
      targets = this.#strategy.decide(view);
    }
    view.moveTo(last);
    for (const [symbol, weight] of targets) {
      if (!Number.isFinite(weight) || !this.#history.symbols.includes(symbol)) {
        throw new GauntletError(
          "invalid-argument",
          `${this.#source.name} wants ${weight} of ${symbol} at bar ${last}`,
        );
      }
    }
    const closes: Record<string, number> = {};
    const funding: Record<string, number> = {};
    for (const symbol of view.symbols) {
      closes[symbol] = view.close(symbol);
      const rate = view.funding(symbol);
      if (rate !== undefined) funding[symbol] = rate;
    }
    this.#decided = { index: last, targets, closes, funding };
    return this.#decided;
  }

  // Trains for the fold of the last bar, when that is a new one. Folds in
  // between have no say in what is held now.
  #train(grid: Grid, last: number, training: Training): void {
    const { trainBars, purgeBars } = training;
    if (last < trainBars + purgeBars) {
      this.#next = last + 1;
      return;
    }
    const folds = walkForward({ length: last + 1, ...training });
    const at = folds.length - 1;
    const fold = folds[at];
    if (fold === undefined || at === this.#fold) return;
    const { train, test } = fold;
    const close = (grid.t[train.to - 1] as number) + grid.intervalMs;
    this.#strategy = this.#source.create(this.#params, grid.data);
    this.#strategy.fit?.(knownAt(grid.data, close), train.from, train.to);
    this.#next = Math.max(this.#firstBar, test.from, this.#strategy.warmup - 1);
    this.#fold = at;
  }
}
