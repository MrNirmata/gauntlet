import { GauntletError } from "../base/errors.ts";
import { digest } from "../base/json.ts";
import {
  alignCandles,
  type CandleSeries,
  type DatasetManifest,
  type FundingSeries,
  lastFundingRows,
} from "../market/index.ts";
import type { MarketData } from "./types.ts";

export type GridSymbol = {
  readonly symbol: string;
  // Prices and volume are NaN where there is no candle.
  readonly candles: CandleSeries;
  readonly present: Uint8Array;
  readonly funding: FundingSeries | undefined;
  // For each bar, the row of the last funding paid by its close, or -1.
  readonly fundingRow: Int32Array;
  readonly lastBar: number;
};

// All symbols on one clock without holes. Bar i covers [t[i], t[i] + interval)
// and everything here counts in bars.
export type Grid = {
  readonly data: MarketData;
  readonly intervalMs: number;
  readonly length: number;
  readonly t: Float64Array;
  readonly symbols: readonly GridSymbol[];
};

export function gridOf(data: MarketData): Grid {
  const { series, present, intervalMs, length, t } = alignCandles([
    ...data.candles.values(),
  ]);
  const closes = t.map((open) => open + intervalMs);
  const symbols = [...series].map(([symbol, candles]): GridSymbol => {
    const mask = present.get(symbol) as Uint8Array;
    const funding = data.funding.get(symbol);
    return {
      symbol,
      candles,
      present: mask,
      funding,
      fundingRow: funding
        ? lastFundingRows(funding, closes)
        : new Int32Array(length).fill(-1),
      lastBar: mask.lastIndexOf(1),
    };
  });
  return { data, intervalMs, length, t, symbols };
}

export function closeTime(grid: Grid, bar: number): number {
  const open = grid.t[bar];
  if (open === undefined) {
    throw new GauntletError("invalid-argument", `there is no bar ${bar}`);
  }
  return open + grid.intervalMs;
}

function firstAfter(times: Float64Array, limit: number): number {
  let low = 0;
  let high = times.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((times[middle] as number) <= limit) low = middle + 1;
    else high = middle;
  }
  return low;
}

// What was known at `time`: candles that had closed and funding that had been
// paid. The columns are copies. A view into the same buffer would hand the
// future to anyone who reads `.buffer`. A symbol without a candle yet is not
// there at all.
export function knownAt(data: MarketData, time: number): MarketData {
  const candles = new Map<string, CandleSeries>();
  const funding = new Map<string, FundingSeries>();
  for (const [symbol, series] of data.candles) {
    const length = firstAfter(series.t, time - series.intervalMs);
    if (length === 0) continue;
    candles.set(symbol, {
      symbol,
      intervalMs: series.intervalMs,
      length,
      t: series.t.slice(0, length),
      open: series.open.slice(0, length),
      high: series.high.slice(0, length),
      low: series.low.slice(0, length),
      close: series.close.slice(0, length),
      volume: series.volume.slice(0, length),
    });
    const paid = data.funding.get(symbol);
    if (paid) {
      const rows = firstAfter(paid.t, time);
      funding.set(symbol, {
        symbol,
        length: rows,
        t: paid.t.slice(0, rows),
        rate: paid.rate.slice(0, rows),
      });
    }
  }
  if (candles.size === 0) {
    throw new GauntletError("invalid-argument", "no candle had closed by then");
  }
  return { candles, funding, manifest: data.manifest };
}

export function withSymbols(
  data: MarketData,
  symbols: readonly string[],
): MarketData {
  const candles = new Map<string, CandleSeries>();
  const funding = new Map<string, FundingSeries>();
  for (const symbol of symbols) {
    const series = data.candles.get(symbol);
    if (!series) {
      throw new GauntletError("not-found", `the dataset has no ${symbol}`);
    }
    candles.set(symbol, series);
    const paid = data.funding.get(symbol);
    if (paid) funding.set(symbol, paid);
  }
  return { candles, funding, manifest: data.manifest };
}

// The content of the files and nothing else: a dataset that was fetched twice
// and came out the same is the same dataset.
export function datasetDigest(manifest: DatasetManifest): string {
  return digest(manifest.files);
}
