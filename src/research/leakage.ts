import { GauntletError, messageOf } from "../base/errors.ts";
import type { Prng } from "../base/prng.ts";
import type { CandleSeries, FundingSeries } from "../market/index.ts";
import { closeTime, type Grid, gridOf, knownAt } from "./data.ts";
import { type DecideOptions, decideTargets } from "./decide.ts";
import type { MarketData } from "./types.ts";

// mirror: every later move goes the other way.
// shock: later prices also follow a random walk of their own, from the open
//   of the next bar on.
// cut: there is no later data at all.
export const ALTERATIONS = ["mirror", "shock", "cut"] as const;
export type Alteration = (typeof ALTERATIONS)[number];

const SHOCK_PER_BAR = 0.05;

// The same past and another future. Everything that was not known at `time`
// is changed: candles that close later, their volume, and later funding.
export function alterFuture(
  data: MarketData,
  time: number,
  alteration: Alteration,
  prng: Prng,
): MarketData {
  if (alteration === "cut") return knownAt(data, time);
  const candles = new Map<string, CandleSeries>();
  const funding = new Map<string, FundingSeries>();
  for (const [symbol, series] of data.candles) {
    const random = prng.fork(symbol);
    candles.set(
      symbol,
      alterCandles(series, time, alteration === "shock", random),
    );
    const paid = data.funding.get(symbol);
    if (paid) {
      const rate = paid.rate.map((value, row) =>
        (paid.t[row] as number) > time
          ? -value + random.normal(0, 1e-4)
          : value,
      );
      funding.set(symbol, { ...paid, rate });
    }
  }
  return { candles, funding, manifest: data.manifest };
}

function alterCandles(
  series: CandleSeries,
  time: number,
  shock: boolean,
  prng: Prng,
): CandleSeries {
  const altered = {
    ...series,
    open: series.open.slice(),
    high: series.high.slice(),
    low: series.low.slice(),
    close: series.close.slice(),
    volume: series.volume.slice(),
  };
  let first = 0;
  while (
    first < series.length &&
    (series.t[first] as number) + series.intervalMs <= time
  ) {
    first += 1;
  }
  const anchor = series.close[first - 1] ?? series.open[0] ?? 1;
  let walk = 0;
  for (let row = first; row < series.length; row += 1) {
    if (shock) walk += prng.normal(0, SHOCK_PER_BAR);
    // x -> anchor^2 / x turns a rise into a fall of the same log size, and
    // the high into the low.
    const mirror = (price: number): number =>
      (anchor / price) * anchor * Math.exp(walk);
    altered.open[row] = mirror(series.open[row] as number);
    altered.close[row] = mirror(series.close[row] as number);
    altered.high[row] = mirror(series.low[row] as number);
    altered.low[row] = mirror(series.high[row] as number);
    altered.volume[row] =
      (series.volume[row] as number) * Math.exp(prng.normal(0, 1));
  }
  return altered;
}

export type Leak = {
  // Data after this bar was altered, and something at `bar` changed. Bar
  // equals cut for a peek of one bar.
  readonly cut: number;
  readonly bar: number;
  readonly symbol: string;
  readonly alteration: Alteration | "none";
  readonly before: number;
  readonly after: number;
  // The run on altered data failed, which also tells the two apart.
  readonly error?: string;
};

export type LeakageReport = {
  readonly clean: boolean;
  readonly cuts: number;
  // Values compared, over all runs.
  readonly compared: number;
  // The first one of each run that has any.
  readonly leaks: readonly Leak[];
};

export type LeakageOptions = {
  readonly prng: Prng;
  readonly cuts?: number;
};

export const DEFAULT_CUTS = 8;
const MAX_CUTS = 10_000;

type Difference = Pick<Leak, "bar" | "symbol" | "before" | "after">;
type Comparison = { readonly compared: number; readonly found?: Difference };

// Runs the same thing on histories that agree up to the cut and differ after
// it. Whatever is said to be known at the cut has to come out the same, to
// the last bit. The run without an alteration comes first: something that
// differs from itself is not repeatable, and nothing else can be said of it.
function search<T>(
  grid: Grid,
  range: { readonly from: number; readonly to: number },
  options: LeakageOptions,
  run: (data: MarketData, cut: number) => T,
  compare: (before: T, after: T, cut: number) => Comparison,
): LeakageReport {
  const count = options.cuts ?? DEFAULT_CUTS;
  if (!Number.isInteger(count) || count < 1 || count > MAX_CUTS) {
    throw new GauntletError("invalid-argument", `${count} cuts`);
  }
  const leaks: Leak[] = [];
  let compared = 0;
  const base = run(grid.data, range.to - 1);
  const attempt = (
    data: MarketData,
    cut: number,
    alteration: Leak["alteration"],
  ): void => {
    let result: Comparison;
    try {
      result = compare(base, run(data, cut), cut);
    } catch (error) {
      leaks.push({
        cut,
        bar: cut,
        symbol: "",
        alteration,
        before: Number.NaN,
        after: Number.NaN,
        error: messageOf(error),
      });
      return;
    }
    compared += result.compared;
    if (result.found) leaks.push({ cut, alteration, ...result.found });
  };
  attempt(grid.data, range.to - 1, "none");
  if (leaks.length === 0) {
    for (const cut of cutPoints(range, count, options.prng.fork("cuts"))) {
      for (const alteration of ALTERATIONS) {
        const prng = options.prng.fork(`${alteration}/${cut}`);
        const time = closeTime(grid, cut);
        attempt(
          alterFuture(grid.data, time, alteration, prng),
          cut,
          alteration,
        );
      }
    }
  }
  return { clean: leaks.length === 0, cuts: count, compared, leaks };
}

// One at random from each of `count` equal parts of the range.
function cutPoints(
  { from, to }: { readonly from: number; readonly to: number },
  count: number,
  prng: Prng,
): number[] {
  // The last bar has no future to alter.
  const length = to - 1 - from;
  if (length < 1) {
    throw new GauntletError("invalid-argument", "no bar has a future to alter");
  }
  const cuts = new Set<number>();
  for (let part = 0; part < count; part += 1) {
    const low = Math.floor((part * length) / count);
    const high = Math.max(low + 1, Math.floor(((part + 1) * length) / count));
    cuts.add(from + Math.min(length - 1, low + prng.int(high - low)));
  }
  return [...cuts];
}

function same(a: number, b: number): boolean {
  return a === b || (Number.isNaN(a) && Number.isNaN(b));
}

// The strategy with everything around it: how it is made, the data it is made
// from, its fits, and its decisions.
export function strategyLeakage(
  run: DecideOptions,
  options: LeakageOptions,
): LeakageReport {
  const { grid, from } = run;
  return search(
    grid,
    run,
    options,
    (data, cut) =>
      decideTargets({
        ...run,
        grid: data === grid.data ? grid : gridOf(data),
        to: cut + 1,
      }),
    (before, after, cut) => {
      // Cutting the future can take away a symbol that was not listed yet, so
      // columns are matched by name.
      const compared = (cut + 1 - from) * before.symbols.length;
      for (let bar = from; bar <= cut; bar += 1) {
        for (const [column, symbol] of before.symbols.entries()) {
          const other = after.symbols.indexOf(symbol);
          const row = bar - from;
          const old = before.values[row * before.symbols.length + column] ?? 0;
          const now =
            other < 0
              ? 0
              : (after.values[row * after.symbols.length + other] as number);
          if (!same(old, now)) {
            return {
              compared,
              found: { bar, symbol, before: old, after: now },
            };
          }
        }
      }
      return { compared };
    },
  );
}

// One value for each bar of the grid and each symbol, as known at its close.
export type FeatureColumns = ReadonlyMap<string, Float64Array>;

export function featureLeakage(
  compute: (data: MarketData) => FeatureColumns,
  data: MarketData,
  options: LeakageOptions,
): LeakageReport {
  const grid = gridOf(data);
  return search(
    grid,
    { from: 0, to: grid.length },
    options,
    (altered) => compute(altered),
    (before, after, cut) => {
      let compared = 0;
      for (const [symbol, values] of before) {
        const other = after.get(symbol);
        for (let bar = 0; bar <= cut; bar += 1) {
          const old = values[bar] ?? Number.NaN;
          const now = other?.[bar] ?? Number.NaN;
          compared += 1;
          if (!same(old, now)) {
            return {
              compared,
              found: { bar, symbol, before: old, after: now },
            };
          }
        }
      }
      return { compared };
    },
  );
}

export type LabelColumns = {
  // The bar at whose close the sample is taken, and the last bar the label
  // looks at.
  readonly start: ArrayLike<number>;
  readonly end: ArrayLike<number>;
  readonly value: ArrayLike<number>;
};

// A label does look ahead, up to its end. That end is what purging relies on,
// so what is tested is that it is true: a label that ends at or before the
// cut does not change when the bars after the cut do.
export function labelLeakage(
  compute: (data: MarketData) => ReadonlyMap<string, LabelColumns>,
  data: MarketData,
  options: LeakageOptions,
): LeakageReport {
  const grid = gridOf(data);
  return search(
    grid,
    { from: 0, to: grid.length },
    options,
    (altered) => compute(altered),
    (before, after, cut) => {
      let compared = 0;
      for (const [symbol, labels] of before) {
        const settled = new Map<number, number>();
        const other = after.get(symbol);
        for (let row = 0; row < (other?.start.length ?? 0); row += 1) {
          if ((other?.end[row] as number) > cut) continue;
          settled.set(other?.start[row] as number, other?.value[row] as number);
        }
        for (let row = 0; row < labels.start.length; row += 1) {
          if ((labels.end[row] as number) > cut) continue;
          const bar = labels.start[row] as number;
          const old = labels.value[row] as number;
          const now = settled.get(bar) ?? Number.NaN;
          compared += 1;
          if (!same(old, now)) {
            return {
              compared,
              found: { bar, symbol, before: old, after: now },
            };
          }
        }
      }
      return { compared };
    },
  );
}
