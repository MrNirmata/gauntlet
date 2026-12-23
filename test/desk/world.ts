import { VirtualClock } from "../../src/base/clock.ts";
import { fixed } from "../../src/base/fixed.ts";
import { idSource } from "../../src/base/ids.ts";
import { Prng } from "../../src/base/prng.ts";
import { BarHistory } from "../../src/desk/history.ts";
import { openSession, type Session } from "../../src/desk/session.ts";
import type { DeskConfig, Expectation, Stage } from "../../src/desk/types.ts";
import { type Journal, memoryJournal } from "../../src/journal/index.ts";
import {
  candleSeries,
  fundingSeries,
  HOUR_MS,
} from "../../src/market/index.ts";
import type { MarketData, StrategySource } from "../../src/research/index.ts";
import type { RiskConfig } from "../../src/risk/index.ts";
import {
  Exchange,
  perpMarket,
  SimVenue,
  type VenueEvent,
} from "../../src/venue/index.ts";
import { deskConfig, EXPECTATION, limits } from "./support.ts";

export const START = Date.UTC(2025, 0, 1, 12);
export const PRICES: Readonly<Record<string, number>> = { AAA: 100, BBB: 50 };
const SEED_BARS = 5;

// Wants what the table says for the number of the bar.
export function scripted(
  table: Readonly<Record<number, Readonly<Record<string, number>>>>,
): StrategySource {
  return {
    name: "scripted",
    describe: "a table",
    grid: [{}],
    create: (params) => ({
      name: "scripted",
      params,
      warmup: 1,
      decide: (view) => new Map(Object.entries(table[view.index] ?? {})),
    }),
  };
}

export const SCRIPTED: DeskConfig = deskConfig({
  strategy: { name: "scripted", params: {}, firstBar: 0 },
  execution: { maxTargetAgeMs: 30 * 60_000, band: 0.001 },
});

// Candles that stand still, up to START + bars hours.
export function flat(bars: number): MarketData {
  const symbols = Object.keys(PRICES);
  const from = START - SEED_BARS * HOUR_MS;
  return {
    candles: new Map(
      symbols.map((symbol) => {
        const price = PRICES[symbol] as number;
        const rows = Array.from({ length: SEED_BARS + bars }, (_, at) => ({
          t: from + at * HOUR_MS,
          open: price,
          high: price,
          low: price,
          close: price,
          volume: 100_000,
          trades: 1,
        }));
        return [symbol, candleSeries(symbol, HOUR_MS, rows)];
      }),
    ),
    funding: new Map(
      symbols.map((symbol) => [symbol, fundingSeries(symbol, [])]),
    ),
    manifest: {
      name: "flat",
      source: "test",
      symbols,
      intervalMs: HOUR_MS,
      from,
      to: START + bars * HOUR_MS,
      rows: 0,
      files: {},
    },
  };
}

// Adds what flat(bars) has and the history does not.
export function learn(history: BarHistory, bars: number): void {
  const { candles } = flat(bars);
  while (history.end < START + bars * HOUR_MS) {
    const t = history.end;
    const row = Math.round((t - (START - SEED_BARS * HOUR_MS)) / HOUR_MS);
    history.append({
      t,
      candles: new Map(
        [...candles].map(([symbol, series]) => {
          const price = series.close[row] as number;
          const flatCandle = { open: price, high: price, low: price };
          const volume = series.volume[row] as number;
          return [
            symbol,
            { t, ...flatCandle, close: price, volume, trades: 1 },
          ];
        }),
      ),
    });
  }
}

export type OpenOptions = {
  readonly journal?: Journal;
  readonly source?: StrategySource;
  readonly config?: DeskConfig;
  readonly limits?: RiskConfig;
  readonly stage?: Stage;
  readonly expectation?: Expectation;
  readonly history?: BarHistory;
  // Changes the venue before anybody else has it.
  readonly touch?: (venue: SimVenue) => void;
};

// An exchange that outlives the process of the desk, with a market maker whose
// quotes are fresh whenever they are looked at.
export class World {
  readonly clock = new VirtualClock(START);
  readonly prng: Prng;
  readonly exchange: Exchange;
  readonly journal: Journal;
  // What the venue would answer to a question about past fills.
  readonly fills: Extract<VenueEvent, { readonly type: "fill" }>[] = [];
  // The number of bars that have closed since the start.
  closed = 0;
  #quotes = 0;

  constructor(seed = 1) {
    this.prng = new Prng(seed);
    this.exchange = new Exchange({
      clock: this.clock,
      markets: Object.keys(PRICES).map((symbol) =>
        perpMarket(symbol, { sizeDecimals: 2, maxLeverage: 20 }),
      ),
      pricing: "external",
      insuranceFund: fixed(10_000_000),
    });
    this.exchange.openAccount("maker");
    this.exchange.deposit("maker", fixed(1_000_000_000));
    this.exchange.openAccount("desk");
    this.exchange.deposit("desk", fixed(100_000));
    for (const [symbol, price] of Object.entries(PRICES)) {
      this.quote(symbol, price);
    }
    this.journal = memoryJournal({ clock: this.clock, id: "world" });
    this.bareVenue().subscribe((event) => {
      if (event.type === "fill") this.fills.push(event);
    });
  }

  quote(symbol: string, mark: number, depth = 2000): void {
    this.exchange.cancelAll("maker", symbol);
    this.exchange.pushMark(symbol, fixed(mark));
    for (const [side, factor] of [
      ["buy", 0.9998],
      ["sell", 1.0002],
    ] as const) {
      this.#quotes += 1;
      this.exchange.place("maker", {
        clientId: `q${this.#quotes}`,
        symbol,
        side,
        size: fixed(depth),
        price: fixed((mark * factor).toPrecision(5)),
        tif: "gtc",
        reduceOnly: false,
      });
    }
  }

  // The next hour begins. The history learns the bar that ended.
  async nextHour(history: BarHistory, note = true): Promise<void> {
    this.closed += 1;
    await this.clock.advanceTo(START + this.closed * HOUR_MS);
    if (note) learn(history, this.closed);
  }

  bareVenue(): SimVenue {
    return new SimVenue({
      exchange: this.exchange,
      account: "desk",
      clock: this.clock,
      prng: this.prng.fork("venue"),
    });
  }

  async open(options: OpenOptions = {}): Promise<Session> {
    const venue = this.bareVenue();
    options.touch?.(venue);
    return openSession({
      venue,
      journal: options.journal ?? this.journal,
      clock: this.clock,
      config: options.config ?? SCRIPTED,
      limits: options.limits ?? limits(),
      by: "ann",
      ids: idSource(this.clock, this.prng.fork("ids")),
      history: options.history ?? new BarHistory(flat(this.closed)),
      mode: "replay",
      source: options.source ?? scripted({}),
      start: {
        stage: options.stage ?? "paper",
        expectation: options.expectation ?? EXPECTATION,
      },
    });
  }

  position(symbol: string): string {
    const found = this.exchange
      .account("desk")
      .positions.find((item) => item.symbol === symbol);
    return String(found?.size ?? 0n);
  }
}

// Lets time pass until the promise is settled.
export async function pass<T>(
  clock: VirtualClock,
  promise: Promise<T>,
  stepMs = 500,
): Promise<T> {
  let settled = false;
  const done = (): void => {
    settled = true;
  };
  promise.then(done, done);
  for (let step = 0; !settled; step += 1) {
    if (step > 2000) throw new Error("it takes too long");
    await clock.advance(step < 4 ? 0 : stepMs);
  }
  return promise;
}
