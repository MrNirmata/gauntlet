import type { VirtualClock } from "../base/clock.ts";
import { GauntletError } from "../base/errors.ts";
import { type Fixed, fixed } from "../base/fixed.ts";
import { idSource } from "../base/ids.ts";
import { Prng } from "../base/prng.ts";
import type { Head, Journal } from "../journal/index.ts";
import type { Candle, Instrument } from "../market/index.ts";
import {
  type Grid,
  gridOf,
  type MarketData,
  type StrategySource,
} from "../research/index.ts";
import type { RiskConfig } from "../risk/index.ts";
import {
  CandleMarket,
  Exchange,
  type MarketSpec,
  perpMarket,
  QuoteFeed,
  SimVenue,
} from "../venue/index.ts";
import { BarHistory } from "./history.ts";
import { openSession, type Session } from "./session.ts";
import type { DeskConfig, Expectation, Stage } from "./types.ts";

const ACCOUNT = "desk";
const INSURANCE = fixed(1_000_000_000);

export type ReplayOptions = {
  readonly data: MarketData;
  readonly instruments: ReadonlyMap<string, Instrument>;
  readonly config: DeskConfig;
  readonly limits: RiskConfig;
  // Stamps its records with the clock of this replay.
  readonly journal: Journal;
  readonly clock: VirtualClock;
  readonly by: string;
  readonly seed: number;
  readonly capital: Fixed;
  // Bars of the data that are played. What comes before is history.
  readonly from: number;
  readonly to: number;
  readonly start: { readonly stage: Stage; readonly expectation: Expectation };
  readonly source?: StrategySource;
  // Called after each point of the path, for whoever wants to interfere.
  readonly onPoint?: (at: ReplayPoint) => void | Promise<void>;
  readonly signal?: AbortSignal;
};

export type ReplayPoint = {
  readonly bar: number;
  readonly exchange: Exchange;
  readonly venue: SimVenue;
  readonly session: Session;
};

export type ReplayResult = {
  readonly bars: number;
  readonly head: Head;
  readonly equity: Fixed;
};

// When the clock of a replay has to start: at the open of its first bar.
export function replayStart(data: MarketData, from: number): number {
  const t = gridOf(data).t[from];
  if (t !== undefined) return t;
  throw new GauntletError("invalid-argument", `the data has no bar ${from}`);
}

// The loop of the live desk over candles, as fast as it goes. Nothing in it
// takes the time or a random number from outside, so the same data, seed,
// and settings give the same records and the same last hash.
//
// The candles become a path with a book around it, see CandleMarket. A bar
// closes at the moment the next one opens, and then the desk decides and
// starts to trade.
export async function replayDesk(
  options: ReplayOptions,
): Promise<ReplayResult> {
  const { data, config, clock, journal, from, to, signal } = options;
  const grid = gridOf(data);
  checkRange(grid, from, to);
  const prng = new Prng(options.seed);
  const exchange = new Exchange({
    clock,
    markets: grid.symbols.map(({ symbol }) =>
      marketOf(symbol, options.instruments.get(symbol)),
    ),
    pricing: "external",
    insuranceFund: INSURANCE,
  });
  const feed = new QuoteFeed({ exchange, now: () => clock.now() });
  exchange.openAccount(ACCOUNT);
  exchange.deposit(ACCOUNT, options.capital);
  const venue = new SimVenue({
    exchange,
    account: ACCOUNT,
    clock,
    prng: prng.fork("venue"),
  });
  const markets = grid.symbols.map(({ symbol, candles, funding }) => {
    const cut = (column: Float64Array): Float64Array => column.slice(from, to);
    return new CandleMarket({
      exchange,
      feed,
      clock,
      against: ACCOUNT,
      series: {
        symbol,
        intervalMs: grid.intervalMs,
        length: to - from,
        t: cut(candles.t),
        open: cut(candles.open),
        high: cut(candles.high),
        low: cut(candles.low),
        close: cut(candles.close),
        volume: cut(candles.volume),
      },
      ...(funding === undefined ? {} : { funding }),
    });
  });
  const start = grid.t[from] as number;
  const history = new BarHistory(cutBefore(data, start));
  // Every market shows its first quote before the books are opened.
  for (const market of markets) await market.step();
  const session = await openSession({
    venue,
    journal,
    clock,
    config,
    limits: options.limits,
    by: options.by,
    history,
    mode: "replay",
    ids: idSource(clock, prng.fork("ids")),
    start: options.start,
    ...(options.source === undefined ? {} : { source: options.source }),
  });
  let bars = 0;
  try {
    for (let bar = from; bar < to && !signal?.aborted; bar += 1) {
      if (bar > from) {
        for (const market of markets) await market.step();
        learn(history, grid, bar - 1);
      }
      for (;;) {
        await options.onPoint?.({ bar, exchange, venue, session });
        await session.step();
        if (markets.every((market) => market.bar > bar - from)) break;
        for (const market of markets) await market.step();
      }
      bars += 1;
    }
    await session.gate.tick();
  } finally {
    await session.close();
    venue.close();
  }
  return {
    bars,
    head: journal.head(),
    equity: exchange.account(ACCOUNT).equity,
  };
}

// The bar that just closed, and the funding paid by then.
function learn(history: BarHistory, grid: Grid, bar: number): void {
  const t = grid.t[bar] as number;
  const candles = new Map<string, Candle>();
  for (const { symbol, candles: series, funding } of grid.symbols) {
    candles.set(symbol, {
      t,
      open: series.open[bar] as number,
      high: series.high[bar] as number,
      low: series.low[bar] as number,
      close: series.close[bar] as number,
      volume: series.volume[bar] as number,
      trades: 0,
    });
    const rates = [];
    for (let row = funding?.length ?? 0; funding && row > 0; row -= 1) {
      const paid = funding.t[row - 1] as number;
      if (paid <= t) break;
      if (paid <= t + grid.intervalMs) {
        rates.unshift({ t: paid, rate: funding.rate[row - 1] as number });
      }
    }
    history.pay(symbol, rates);
  }
  history.append({ t, candles });
}

function cutBefore(data: MarketData, end: number): MarketData {
  const candles = new Map(
    [...data.candles].map(([symbol, series]) => {
      const length = series.t.filter((t) => t < end).length;
      const cut = (column: Float64Array): Float64Array =>
        column.slice(0, length);
      return [
        symbol,
        {
          symbol,
          intervalMs: series.intervalMs,
          length,
          t: cut(series.t),
          open: cut(series.open),
          high: cut(series.high),
          low: cut(series.low),
          close: cut(series.close),
          volume: cut(series.volume),
        },
      ] as const;
    }),
  );
  const funding = new Map(
    [...data.funding].map(([symbol, series]) => {
      const length = series.t.filter((t) => t <= end).length;
      return [
        symbol,
        {
          symbol,
          length,
          t: series.t.slice(0, length),
          rate: series.rate.slice(0, length),
        },
      ] as const;
    }),
  );
  return { candles, funding, manifest: data.manifest };
}

function checkRange(grid: Grid, from: number, to: number): void {
  if (!(from >= 1 && from < to && to <= grid.length)) {
    throw new GauntletError(
      "invalid-argument",
      `bars ${from} to ${to} are not inside 1 to ${grid.length}`,
    );
  }
  for (const { symbol, present } of grid.symbols) {
    const hole = present.indexOf(0, from);
    if (hole !== -1 && hole < to) {
      throw new GauntletError(
        "invalid-argument",
        `${symbol} has no candle at bar ${hole}, and a replay plays none that is missing`,
      );
    }
  }
}

function marketOf(symbol: string, known: Instrument | undefined): MarketSpec {
  if (known === undefined) {
    throw new GauntletError(
      "invalid-argument",
      `the data does not say what lots ${symbol} trades in`,
    );
  }
  const { sizeDecimals, maxLeverage, minNotional } = known;
  return perpMarket(symbol, { sizeDecimals, maxLeverage, minNotional });
}
