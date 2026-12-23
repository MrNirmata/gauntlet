import type { Fixed } from "../base/fixed.ts";

export type Side = "buy" | "sell";

export type Instrument = {
  readonly symbol: string;
  readonly kind: "perp";
  // Decimals of the size. On Hyperliquid a perp price has at most five
  // significant figures and at most 6 - sizeDecimals decimals, and an integer
  // price is always allowed.
  readonly sizeDecimals: number;
  readonly maxLeverage: number;
  readonly fundingIntervalMs: number;
  // Smallest order, in quote currency.
  readonly minNotional: Fixed;
};

// Prices in the research path are floats. A candle never becomes a balance.
export type Candle = {
  // Open time. The candle covers [t, t + intervalMs) and is known only from
  // t + intervalMs on.
  readonly t: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
  readonly trades: number;
};

export type Trade = {
  readonly t: number;
  readonly symbol: string;
  readonly price: Fixed;
  readonly size: Fixed;
  readonly side: Side;
  readonly id: string;
};

export type BookLevel = { readonly price: Fixed; readonly size: Fixed };

export type BookSnapshot = {
  readonly t: number;
  readonly symbol: string;
  // Best first.
  readonly bids: readonly BookLevel[];
  readonly asks: readonly BookLevel[];
};

export type FundingRate = {
  readonly t: number;
  readonly symbol: string;
  // For one funding interval. Positive: longs pay shorts.
  readonly rate: number;
  readonly premium: number;
};

// Struct of arrays. A study over years of hourly candles touches one or two
// columns at a time.
export type CandleSeries = {
  readonly symbol: string;
  readonly intervalMs: number;
  readonly length: number;
  readonly t: Float64Array;
  readonly open: Float64Array;
  readonly high: Float64Array;
  readonly low: Float64Array;
  readonly close: Float64Array;
  readonly volume: Float64Array;
};

export type FundingSeries = {
  readonly symbol: string;
  readonly length: number;
  readonly t: Float64Array;
  readonly rate: Float64Array;
};

// What a dataset is, so that a result can name the data it came from.
export type DatasetManifest = {
  readonly name: string;
  readonly source: string;
  readonly symbols: readonly string[];
  readonly intervalMs: number;
  readonly from: number;
  readonly to: number;
  readonly rows: number;
  // SHA-256 of each file, by relative path.
  readonly files: Readonly<Record<string, string>>;
  readonly fetchedAt?: number;
};
