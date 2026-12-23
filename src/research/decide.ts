import { GauntletError } from "../base/errors.ts";
import { closeTime, type Grid, knownAt } from "./data.ts";
import type { Fold } from "./splits.ts";
import type {
  MarketData,
  Strategy,
  StrategyFactory,
  StrategyParams,
  Targets,
} from "./types.ts";
import { GridView } from "./view.ts";

// A factory that is also handed the data it will run on. Most research code
// has this shape, with columns computed once for the whole history, and that
// is where most look-ahead comes from. Here it is allowed, and the leakage
// test is what a strategy has to pass afterwards. A StrategyFactory is one of
// these that ignores the data.
export type StrategySource = Omit<StrategyFactory, "create"> & {
  create(params: StrategyParams, data: MarketData): Strategy;
};

// What a strategy wanted to hold at the close of each bar from `from` on.
export type TargetTable = {
  readonly symbols: readonly string[];
  readonly from: number;
  readonly to: number;
  // (to - from) rows with one column for each symbol of the grid.
  readonly values: Float64Array;
};

export type DecideOptions = {
  readonly source: StrategySource;
  readonly params: StrategyParams;
  readonly grid: Grid;
  readonly from: number;
  readonly to: number;
  // Needed by a strategy that fits. The test parts cover [from, to).
  readonly folds?: readonly Fold[];
};

// A strategy that fits is made anew for each fold and gets only the data that
// was known at the end of its training part. One that does not fit is a
// single instance from start to end, so what it remembers it has seen.
export function decideTargets(options: DecideOptions): TargetTable {
  const { source, params, grid, from, to } = options;
  if (!(from >= 0 && to <= grid.length && from < to)) {
    throw new GauntletError(
      "invalid-argument",
      `bars ${from} to ${to} are not inside the ${grid.length} there are`,
    );
  }
  const symbols = grid.symbols.map((item) => item.symbol);
  const column = new Map(symbols.map((symbol, index) => [symbol, index]));
  const values = new Float64Array((to - from) * symbols.length);
  const run = (strategy: Strategy, start: number, end: number): void => {
    const first = Math.max(start, strategy.warmup - 1);
    if (first >= end) return;
    const view = new GridView(grid, first);
    for (let bar = first; bar < end; bar += 1) {
      if (bar > first) view.moveTo(bar);
      const row = (bar - from) * symbols.length;
      write(strategy, strategy.decide(view), column, values, row, view.now);
    }
  };
  const strategy = source.create(params, grid.data);
  if (!strategy.fit) {
    run(strategy, from, to);
    return { symbols, from, to, values };
  }
  let covered = from;
  for (const { train, test } of options.folds ?? []) {
    if (test.to <= from || test.from >= to) continue;
    if (test.from > covered || train.to > test.from) break;
    const known = knownAt(grid.data, closeTime(grid, train.to - 1));
    const fresh = source.create(params, grid.data);
    fresh.fit?.(known, train.from, train.to);
    run(fresh, Math.max(from, test.from), Math.min(to, test.to));
    covered = Math.min(to, test.to);
  }
  if (covered < to) {
    throw new GauntletError(
      "invalid-argument",
      `${source.name} fits, and no fold trains it for bar ${covered}`,
    );
  }
  return { symbols, from, to, values };
}

function write(
  strategy: Strategy,
  targets: Targets,
  column: ReadonlyMap<string, number>,
  values: Float64Array,
  row: number,
  now: number,
): void {
  for (const [symbol, weight] of targets) {
    const at = column.get(symbol);
    if (at === undefined || !Number.isFinite(weight)) {
      throw new GauntletError(
        "invalid-argument",
        `${strategy.name} wants ${weight} of ${symbol} at ${new Date(now).toISOString()}`,
      );
    }
    values[row + at] = weight;
  }
}
