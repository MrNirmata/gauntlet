import { VirtualClock } from "../../src/base/clock.ts";
import { type Journal, memoryJournal } from "../../src/journal/index.ts";
import {
  type CandleSeries,
  type FundingSeries,
  HOUR_MS,
  type Process,
  synthesize,
} from "../../src/market/index.ts";
import type { MarketData } from "../../src/research/types.ts";

export const T0 = Date.UTC(2026, 0, 1);

type Bars = {
  readonly open?: readonly number[];
  readonly high?: readonly number[];
  readonly low?: readonly number[];
  readonly close: readonly number[];
  readonly volume?: readonly number[];
  // Bars that are left out.
  readonly missing?: readonly number[];
};

export function candles(symbol: string, bars: Bars): CandleSeries {
  const { close } = bars;
  const open = bars.open ?? close.map((_, bar) => close[bar - 1] ?? close[0]);
  const keep = close
    .map((_, bar) => bar)
    .filter((bar) => !bars.missing?.includes(bar));
  const pick = (read: (bar: number) => number): Float64Array =>
    Float64Array.from(keep, read);
  const o = (bar: number): number => open[bar] as number;
  const c = (bar: number): number => close[bar] as number;
  return {
    symbol,
    intervalMs: HOUR_MS,
    length: keep.length,
    t: pick((bar) => T0 + bar * HOUR_MS),
    open: pick(o),
    high: pick((bar) => bars.high?.[bar] ?? Math.max(o(bar), c(bar))),
    low: pick((bar) => bars.low?.[bar] ?? Math.min(o(bar), c(bar))),
    close: pick(c),
    volume: pick((bar) => bars.volume?.[bar] ?? 1e9),
  };
}

export function fundingAt(
  symbol: string,
  rows: readonly (readonly [hours: number, rate: number])[],
): FundingSeries {
  return {
    symbol,
    length: rows.length,
    t: Float64Array.from(rows, ([hours]) => T0 + hours * HOUR_MS),
    rate: Float64Array.from(rows, ([, rate]) => rate),
  };
}

export function market(
  series: readonly CandleSeries[],
  funding: readonly FundingSeries[] = [],
): MarketData {
  return {
    candles: new Map(series.map((item) => [item.symbol, item])),
    funding: new Map(funding.map((item) => [item.symbol, item])),
    manifest: {
      name: "hand",
      source: "test",
      symbols: series.map((item) => item.symbol),
      intervalMs: HOUR_MS,
      from: T0,
      to: T0 + Math.max(...series.map((item) => item.length)) * HOUR_MS,
      rows: series.reduce((sum, item) => sum + item.length, 0),
      files: {},
    },
  };
}

const NOISE: Process = {
  kind: "noise",
  volatility: 0.8,
  alpha: 0.08,
  beta: 0.9,
  degrees: 5,
};

export function noise(
  seed: number,
  bars: number,
  symbols: readonly string[] = ["BTC", "ETH", "SOL"],
): MarketData {
  return synthesize({ process: NOISE, seed, symbols, bars }).dataset;
}

export function journal(): Journal {
  return memoryJournal({ id: "test", clock: new VirtualClock(T0) });
}

export function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}
