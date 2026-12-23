import { GauntletError } from "../base/errors.ts";
import type { DatasetInput } from "./dataset.ts";
import { type HyperliquidInfo, MAX_CANDLES } from "./info.ts";
import {
  type CandleInterval,
  intervalMs,
  isoTime,
  missingRanges,
  type TimeRange,
} from "./interval.ts";
import { candleSeries, fundingSeries } from "./series.ts";
import type { Candle, FundingRate } from "./types.ts";

export const HYPERLIQUID_SOURCE =
  "hyperliquid mainnet, api.hyperliquid.xyz/info";

// Trades of the last moment of a candle can reach the answer after the candle
// has ended.
const SETTLE_MS = 10_000;

// A payment is stamped with the time of the block that made it, which is
// within 150 ms after the hour in everything seen so far.
const FUNDING_LAG_MS = 60_000;

// before-first: older than the first row that was served. Either the API no
// longer has it or the market did not exist, and the answer does not say which.
// hole: rows on both sides of it. after-last: the newest rows did not come.
export type MissingReason = "before-first" | "hole" | "after-last";
export type MissingRange = TimeRange & {
  readonly reason: MissingReason;
  readonly rows: number;
};

export type History<T> = {
  readonly symbol: string;
  readonly rows: readonly T[];
  readonly missing: readonly MissingRange[];
};

export type CandleHistory = History<Candle> & {
  // The end of the last candle that had closed when this was asked. Nothing
  // from there on is in rows or in missing.
  readonly closedTo: number;
};

function describeMissing(
  times: readonly number[],
  stepMs: number,
  range: TimeRange,
): MissingRange[] {
  const first = times[0];
  const last = times.at(-1);
  return missingRanges(times, stepMs, range).map((hole) => ({
    ...hole,
    rows: Math.round((hole.to - hole.from) / stepMs),
    reason:
      first === undefined || hole.from < first
        ? "before-first"
        : hole.from > (last as number)
          ? "after-last"
          : "hole",
  }));
}

// Every closed candle of the range that the API serves, and a list of the ones
// it does not. It pages from the newest back, because the API keeps the most
// recent 5000 of an interval, and stops at the first page with nothing in it.
export async function fetchCandles(
  info: HyperliquidInfo,
  symbol: string,
  interval: CandleInterval,
  range: TimeRange,
  signal?: AbortSignal,
): Promise<CandleHistory> {
  const step = intervalMs(interval);
  const from = Math.ceil(range.from / step) * step;
  const to = Math.ceil(range.to / step) * step;
  if (!(from < to)) {
    throw new GauntletError("invalid-argument", "the range holds no candle");
  }
  const pages: (readonly Candle[])[] = [];
  let asOf = Number.POSITIVE_INFINITY;
  for (let end = to; end > from; end -= MAX_CANDLES * step) {
    const start = Math.max(from, end - MAX_CANDLES * step);
    const page = await info.candlePage(
      symbol,
      interval,
      { from: start, to: end },
      signal,
    );
    asOf = Math.min(asOf, page.asOf);
    if (page.candles.length === 0) break;
    pages.unshift(page.candles);
  }
  const closedTo = Math.min(
    Math.floor(range.to / step) * step,
    Math.floor((asOf - SETTLE_MS) / step) * step,
  );
  const rows = pages.flat().filter(({ t }) => t + step <= closedTo);
  return {
    symbol,
    rows,
    closedTo,
    missing: describeMissing(
      rows.map(({ t }) => t),
      step,
      { from, to: Math.max(from, closedTo) },
    ),
  };
}

// Every payment from the first hour of the range to its end, which is
// included: the payment at the close of the last candle belongs to it. The
// time of a row is the hour it was due. A payment later than a minute after
// its hour keeps its own time, and the quality report calls it misaligned.
export async function fetchFunding(
  info: HyperliquidInfo,
  symbol: string,
  range: TimeRange,
  stepMs: number,
  signal?: AbortSignal,
): Promise<History<FundingRate>> {
  const rows: FundingRate[] = [];
  const end = range.to + FUNDING_LAG_MS;
  let from = range.from;
  while (from < end) {
    const page = await info.fundingPage(symbol, { from, to: end }, signal);
    const last = page.at(-1);
    if (last === undefined) break;
    for (const row of page) {
      const lag = row.t % stepMs;
      const t = lag <= FUNDING_LAG_MS ? row.t - lag : row.t;
      const before = rows.at(-1);
      if (before !== undefined && t <= before.t) {
        throw new GauntletError(
          "corrupt",
          `${symbol}: two funding payments for ${isoTime(t)}`,
        );
      }
      rows.push({ ...row, t });
    }
    from = last.t + 1;
  }
  return {
    symbol,
    rows,
    missing: describeMissing(
      rows.map(({ t }) => t),
      stepMs,
      { from: range.from, to: range.to + stepMs },
    ),
  };
}

export type DownloadRequest = {
  readonly name: string;
  readonly symbols: readonly string[];
  readonly interval: CandleInterval;
  readonly range: TimeRange;
  readonly onSymbol?: (symbol: string) => void;
};

export type Download = {
  readonly input: DatasetInput;
  readonly candles: readonly CandleHistory[];
  readonly funding: readonly History<FundingRate>[];
};

// Candles, and the funding over the span that the candles turned out to cover.
export async function downloadDataset(
  info: HyperliquidInfo,
  request: DownloadRequest,
  signal?: AbortSignal,
): Promise<Download> {
  const { name, symbols, interval, range } = request;
  const step = intervalMs(interval);
  const listings = new Map(
    (await info.meta(signal)).map((item) => [item.instrument.symbol, item]),
  );
  const instruments = symbols.map((symbol) => {
    const listing = listings.get(symbol);
    if (listing === undefined) {
      throw new GauntletError("not-found", `Hyperliquid lists no ${symbol}`);
    }
    return listing.instrument;
  });
  const candles: CandleHistory[] = [];
  const funding: History<FundingRate>[] = [];
  for (const instrument of instruments) {
    const { symbol, fundingIntervalMs } = instrument;
    request.onSymbol?.(symbol);
    const history = await fetchCandles(info, symbol, interval, range, signal);
    const first = history.rows[0];
    const last = history.rows.at(-1);
    if (first === undefined || last === undefined) {
      throw new GauntletError(
        "not-found",
        `no closed ${interval} candle of ${symbol} was served for the range`,
      );
    }
    candles.push(history);
    const covered = { from: first.t, to: last.t + step };
    funding.push(
      await fetchFunding(info, symbol, covered, fundingIntervalMs, signal),
    );
  }
  const closedTo = Math.max(...candles.map((history) => history.closedTo));
  return {
    candles,
    funding,
    input: {
      name,
      source: HYPERLIQUID_SOURCE,
      intervalMs: step,
      asOf: closedTo,
      fetchedAt: info.now(),
      candles: candles.map(({ symbol, rows }) =>
        candleSeries(symbol, step, rows),
      ),
      funding: funding.map(({ symbol, rows }) => fundingSeries(symbol, rows)),
      instruments,
    },
  };
}
