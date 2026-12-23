import { GauntletError } from "../base/errors.ts";
import { DAY_MS } from "./interval.ts";
import { checkSorted, type StoredCandles } from "./series.ts";
import type { CandleSeries, FundingSeries } from "./types.ts";

export type PartialBar = {
  readonly t: number;
  readonly have: number;
  readonly need: number;
};

export type Resampled = {
  readonly series: StoredCandles;
  // Bars that were left out because a candle in them is missing.
  readonly partial: readonly PartialBar[];
};

// Bars open on multiples of the target since the epoch, which are the UTC
// boundaries for anything up to a day. A bar is made only from all of its
// candles: one that is short has the wrong high, low, and volume, and the last
// one would change when the rest arrives.
export function resample(series: StoredCandles, targetMs: number): Resampled {
  const { intervalMs } = series;
  if (
    !Number.isSafeInteger(targetMs) ||
    targetMs <= intervalMs ||
    targetMs % intervalMs !== 0 ||
    DAY_MS % targetMs !== 0
  ) {
    throw new GauntletError(
      "invalid-argument",
      `${intervalMs}ms candles do not make ${targetMs}ms bars that fit a day`,
    );
  }
  checkSorted(series.symbol, series.t, true);
  const need = targetMs / intervalMs;
  const bars: { t: number; first: number }[] = [];
  const partial: PartialBar[] = [];
  let first = 0;
  while (first < series.length) {
    const start = series.t[first] as number;
    if (start % intervalMs !== 0) {
      throw new GauntletError(
        "invalid-argument",
        `${series.symbol}: a candle at ${start} is not on its own grid`,
      );
    }
    const t = start - (start % targetMs);
    let next = first + 1;
    while (next < series.length && (series.t[next] as number) < t + targetMs) {
      next += 1;
    }
    if (next - first === need) bars.push({ t, first });
    else partial.push({ t, have: next - first, need });
    first = next;
  }
  const reduce = (
    column: Float64Array,
    join: (a: number, b: number) => number,
  ): Float64Array =>
    Float64Array.from(bars, (bar) =>
      column.subarray(bar.first, bar.first + need).reduce(join),
    );
  const sum = (a: number, b: number): number => a + b;
  return {
    partial,
    series: {
      symbol: series.symbol,
      intervalMs: targetMs,
      length: bars.length,
      t: Float64Array.from(bars, (bar) => bar.t),
      open: reduce(series.open, (a) => a),
      high: reduce(series.high, (a, b) => Math.max(a, b)),
      low: reduce(series.low, (a, b) => Math.min(a, b)),
      close: reduce(series.close, (_, b) => b),
      volume: reduce(series.volume, sum),
      trades: reduce(series.trades, sum),
    },
  };
}

export type Panel = {
  readonly intervalMs: number;
  readonly length: number;
  // Open times, without a hole.
  readonly t: Float64Array;
  // Every series has the length of the grid. A candle that is missing is NaN
  // in every price and volume, so a sum that forgets the mask is NaN and not
  // slightly wrong.
  readonly series: ReadonlyMap<string, CandleSeries>;
  // 1 where the candle exists.
  readonly present: ReadonlyMap<string, Uint8Array>;
};

const MAX_GRID = 20_000_000;

// all: from the first candle of any symbol to the last of any. common: only
// the span that every symbol covers. Holes inside it stay either way.
export type PanelSpan = "all" | "common";

export function alignCandles(
  items: readonly CandleSeries[],
  span: PanelSpan = "all",
): Panel {
  const intervalMs = items[0]?.intervalMs;
  if (intervalMs === undefined || items.some(({ length }) => length === 0)) {
    throw new GauntletError(
      "invalid-argument",
      "alignment needs series that have candles",
    );
  }
  const firsts: number[] = [];
  const lasts: number[] = [];
  for (const series of items) {
    if (series.intervalMs !== intervalMs) {
      throw new GauntletError(
        "invalid-argument",
        `${series.symbol} has candles of ${series.intervalMs}ms, not ${intervalMs}ms`,
      );
    }
    checkSorted(series.symbol, series.t, true);
    const stray = series.t.find((t) => t % intervalMs !== 0);
    if (stray !== undefined) {
      throw new GauntletError(
        "invalid-argument",
        `${series.symbol}: a candle at ${stray} is not on the grid`,
      );
    }
    firsts.push(series.t[0] as number);
    lasts.push(series.t[series.length - 1] as number);
  }
  const from = span === "all" ? Math.min(...firsts) : Math.max(...firsts);
  const last = span === "all" ? Math.max(...lasts) : Math.min(...lasts);
  const length = Math.max(0, (last - from) / intervalMs + 1);
  if (length * items.length > MAX_GRID) {
    throw new GauntletError(
      "limit-exceeded",
      `a grid of ${length} rows for ${items.length} symbols is too large`,
    );
  }
  const t = Float64Array.from({ length }, (_, row) => from + row * intervalMs);
  const aligned = new Map<string, CandleSeries>();
  const present = new Map<string, Uint8Array>();
  for (const series of items) {
    if (aligned.has(series.symbol)) {
      throw new GauntletError(
        "invalid-argument",
        `${series.symbol} is in the list twice`,
      );
    }
    const mask = new Uint8Array(length);
    const rows: number[] = [];
    series.t.forEach((time, index) => {
      const row = (time - from) / intervalMs;
      if (row < 0 || row >= length) return;
      mask[row] = 1;
      rows.push(row, index);
    });
    const place = (column: Float64Array): Float64Array => {
      const placed = new Float64Array(length).fill(Number.NaN);
      for (let at = 0; at < rows.length; at += 2) {
        placed[rows[at] as number] = column[rows[at + 1] as number] as number;
      }
      return placed;
    };
    present.set(series.symbol, mask);
    aligned.set(series.symbol, {
      symbol: series.symbol,
      intervalMs,
      length,
      t,
      open: place(series.open),
      high: place(series.high),
      low: place(series.low),
      close: place(series.close),
      volume: place(series.volume),
    });
  }
  return { intervalMs, length, t, series: aligned, present };
}

// For each time, the row of the last candle that had closed by then, or -1.
// This is the join for a slow series on a fast grid: a 4h candle that opened
// at 08:00 shows up at 12:00 and not before. `at` is sorted.
export function lastClosedRows(
  series: CandleSeries,
  at: Float64Array,
): Int32Array {
  return lastRows(series.symbol, series.t, series.intervalMs, at);
}

// For each time, the row of the last funding that had been paid by then.
export function lastFundingRows(
  series: FundingSeries,
  at: Float64Array,
): Int32Array {
  return lastRows(series.symbol, series.t, 0, at);
}

function lastRows(
  symbol: string,
  times: Float64Array,
  delayMs: number,
  at: Float64Array,
): Int32Array {
  checkSorted(symbol, times, false);
  checkSorted("the times asked for", at, false);
  const rows = new Int32Array(at.length);
  let row = -1;
  at.forEach((time, index) => {
    while (
      row + 1 < times.length &&
      (times[row + 1] as number) + delayMs <= time
    ) {
      row += 1;
    }
    rows[index] = row;
  });
  return rows;
}
