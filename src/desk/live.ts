import type { Clock } from "../base/clock.ts";
import { GauntletError, messageOf } from "../base/errors.ts";
import type { Fixed } from "../base/fixed.ts";
import { type Logger, silentLogger } from "../base/log.ts";
import type { Prng } from "../base/prng.ts";
import {
  CANDLE_INTERVALS,
  type Candle,
  type FeedEvent,
  fetchCandles,
  fetchFunding,
  HOUR_MS,
  type HyperliquidInfo,
  intervalMs,
  type MarketStream,
  type Subscription,
} from "../market/index.ts";
import { type MarketUpdate, PaperVenue, perpMarket } from "../venue/index.ts";
import type { BarHistory } from "./history.ts";

// A candle is final some seconds after its end, and fetchCandles leaves out
// one that may not be. Asking earlier than this is asking twice.
const BAR_DELAY_MS = 12_000;
const RETRY_MS = 20_000;
// The payment at the close of a bar is part of what a study knew at that
// close. It shows up seconds later. After this long the bar goes on without
// it, as a study does with a payment that its data does not have.
const FUNDING_WAIT_MS = 5 * 60_000;
const FIRST_QUOTE_MS = 60_000;
// The same trouble of the same feed is written down once in this time.
const NOTE_EVERY_MS = 60_000;
// Candles of one interval that the exchange keeps.
const MAX_BARS = 5000;
// Hours for which a rate that is not renewed is still charged.
const MAX_HOURS = 24;

export type LiveSources = {
  readonly info: HyperliquidInfo;
  readonly stream: MarketStream;
};

export type LiveMarketOptions = LiveSources & {
  readonly clock: Clock;
  readonly prng: Prng;
  readonly symbols: readonly string[];
  // The oldest quote that fills an order.
  readonly maxQuoteAgeMs: number;
  // What the account starts with. A restored one gets its own cash instead.
  readonly deposit: Fixed;
  readonly note: (event: string, detail: string) => void;
  readonly signal: AbortSignal;
};

// The public feeds of the exchange, pushed into a venue on paper. Reading is
// all that happens on the network.
//
// Nothing here makes up for a feed that is quiet. The last book gets old, the
// venue halts the symbol, the gate refuses to trade on it, and the desk waits.
export class LiveMarket {
  readonly venue: PaperVenue;
  // Marks from before the first message, for a restored account.
  readonly marks: ReadonlyMap<string, Fixed>;
  readonly #options: LiveMarketOptions;
  readonly #rates = new Map<string, number>();
  readonly #notedAt = new Map<string, number>();
  #hour: number;

  constructor(
    options: LiveMarketOptions,
    venue: PaperVenue,
    marks: ReadonlyMap<string, Fixed>,
  ) {
    this.#options = options;
    this.venue = venue;
    this.marks = marks;
    this.#hour = Math.floor(options.clock.now() / HOUR_MS);
  }

  static async open(options: LiveMarketOptions): Promise<LiveMarket> {
    const { info, clock, prng, symbols, signal } = options;
    const { listings, contexts } = await info.metaAndContexts(signal);
    const known = new Map(
      listings.map((item) => [item.instrument.symbol, item]),
    );
    const markets = symbols.map((symbol) => {
      const listing = known.get(symbol);
      if (listing === undefined || listing.delisted) {
        throw new GauntletError("not-found", `the exchange has no ${symbol}`);
      }
      return perpMarket(symbol, listing.instrument);
    });
    const marks = new Map(
      [...contexts].map(([symbol, { markPrice }]) => [symbol, markPrice]),
    );
    const venue = new PaperVenue({
      clock,
      prng: prng.fork("venue"),
      markets,
      deposit: options.deposit,
      maxQuoteAgeMs: options.maxQuoteAgeMs,
    });
    return new LiveMarket(options, venue, marks);
  }

  // Runs until the signal aborts. It rejects when the exchange turns a feed
  // down, because a symbol without quotes can be neither bought nor sold.
  async run(): Promise<void> {
    const { stream, symbols, signal } = this.#options;
    const feeds = symbols.flatMap((symbol) => [
      this.#pump(
        symbol,
        "book",
        stream.subscribe({ type: "l2Book", symbol, depth: "fast" }),
        (book) => [{ type: "book", book }],
      ),
      this.#pump(
        symbol,
        "trades",
        stream.subscribe({ type: "trades", symbol }),
        (trade) => [{ type: "trade", trade }],
      ),
      this.#pump(
        symbol,
        "context",
        stream.subscribe({ type: "activeAssetCtx", symbol }),
        ({ markPrice, oraclePrice, funding }, t) => {
          this.#settle();
          this.#rates.set(symbol, funding);
          const oracle = oraclePrice;
          return [{ type: "mark", t, symbol, mark: markPrice, oracle }];
        },
      ),
    ]);
    const stop = (): void => stream.close();
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    try {
      await Promise.all(feeds);
    } finally {
      signal.removeEventListener("abort", stop);
      stop();
      await Promise.allSettled(feeds);
    }
  }

  // Until every symbol has a book and a mark.
  async ready(signal: AbortSignal): Promise<void> {
    const { clock, symbols } = this.#options;
    const until = clock.now() + FIRST_QUOTE_MS;
    for (;;) {
      const missing = symbols.filter(
        (symbol) =>
          !this.#rates.has(symbol) ||
          this.venue.book(symbol)?.bids[0] === undefined ||
          this.venue.book(symbol)?.asks[0] === undefined,
      );
      if (missing.length === 0) return;
      if (clock.now() >= until) {
        throw new GauntletError(
          "unavailable",
          `no quotes for ${missing.join(", ")}. Is the clock of this machine right?`,
        );
      }
      await clock.sleep(100, signal);
    }
  }

  // Charges the funding of every hour that began since the last look. The
  // rate is the one the exchange last said the hour would settle at. What it
  // did settle at is published later, and it may differ in the last digits.
  #settle(): void {
    const hour = Math.floor(this.#options.clock.now() / HOUR_MS);
    const hours = Math.min(hour - this.#hour, MAX_HOURS);
    this.#hour = Math.max(this.#hour, hour);
    for (let count = 0; count < hours; count += 1) {
      for (const [symbol, rate] of this.#rates) {
        const t = (hour - hours + count + 1) * HOUR_MS;
        this.venue.push({ type: "funding", t, symbol, rate });
      }
    }
  }

  async #pump<T>(
    symbol: string,
    feed: string,
    subscription: Subscription<T>,
    read: (value: T, t: number) => readonly MarketUpdate[],
  ): Promise<void> {
    for await (const event of subscription) {
      if (event.type !== "data") {
        this.#trouble(symbol, feed, event);
        continue;
      }
      try {
        for (const update of read(event.value, event.t)) {
          this.venue.push(update);
        }
      } catch (error) {
        // A book that makes no sense is not used, and the one before it ages.
        this.#note(`${feed} ${symbol} refused`, messageOf(error));
      }
    }
  }

  #trouble(symbol: string, feed: string, event: FeedEvent<unknown>): void {
    if (event.type === "gap") {
      const span = `${event.to - event.from} ms, ${event.dropped} dropped`;
      this.#note(`${feed} ${symbol} gap`, `${event.reason}: ${span}`);
    } else if (event.type === "silent") {
      this.#note(`${feed} ${symbol} silent`, event.reason);
    }
  }

  #note(event: string, detail: string): void {
    const now = this.#options.clock.now();
    const last = this.#notedAt.get(event) ?? Number.NEGATIVE_INFINITY;
    if (now - last < NOTE_EVERY_MS) return;
    this.#notedAt.set(event, now);
    this.#options.note(event, detail);
  }
}

export type FollowOptions = {
  readonly info: HyperliquidInfo;
  readonly history: BarHistory;
  readonly clock: Clock;
  readonly signal: AbortSignal;
  readonly logger?: Logger;
};

// Adds the bars that closed since the last one of the history, all of them.
// They come from the same endpoint as the dataset of a study, and not from
// the candle feed, which knows nothing of the time before it was connected.
// Returns how many there were.
export async function catchUp(options: FollowOptions): Promise<number> {
  const { info, history, clock, signal } = options;
  const { end, symbols, intervalMs: step } = history;
  const now = clock.now();
  if (now < end + step + BAR_DELAY_MS) return 0;
  const interval = CANDLE_INTERVALS.find((item) => intervalMs(item) === step);
  if (interval === undefined) {
    throw new GauntletError(
      "invalid-argument",
      `the exchange has no candles of ${step} ms`,
    );
  }
  if ((now - end) / step > MAX_BARS) {
    throw new GauntletError(
      "unavailable",
      `the history ends ${Math.floor((now - end) / step)} bars ago, and the exchange keeps ${MAX_BARS}`,
    );
  }
  const range = { from: end, to: now };
  const pages = await Promise.all(
    symbols.map((symbol) =>
      fetchCandles(info, symbol, interval, range, signal),
    ),
  );
  let closedTo = Math.min(...pages.map((page) => page.closedTo));
  if (closedTo <= end) return 0;

  const paid = new Map<string, Awaited<ReturnType<typeof fetchFunding>>>();
  for (const symbol of symbols) {
    const last = history.lastPaid(symbol);
    if (last === undefined) continue;
    const page = await fetchFunding(
      info,
      symbol,
      // One that came too late for its own bar comes with this one.
      { from: last + 1, to: closedTo },
      HOUR_MS,
      signal,
    );
    paid.set(symbol, page);
  }
  for (const { missing } of paid.values()) {
    for (const { to } of missing) {
      // The payment that is due last is the one that may still come.
      const due = to - HOUR_MS;
      if (clock.now() - due >= FUNDING_WAIT_MS || due > closedTo) continue;
      const before = Math.floor((due - 1) / step) * step;
      closedTo = Math.min(closedTo, before);
    }
  }

  // From here on there is no wait, so nobody sees half a bar.
  const rows = pages.map(
    ({ symbol, rows: candles }) =>
      [symbol, new Map(candles.map((candle) => [candle.t, candle]))] as const,
  );
  let bars = 0;
  for (let t = end; t + step <= closedTo; t += step) {
    const candles = new Map<string, Candle>();
    for (const [symbol, byTime] of rows) {
      const candle = byTime.get(t);
      if (candle !== undefined) candles.set(symbol, candle);
    }
    if (candles.size === 0) continue;
    history.append({ t, candles });
    bars += 1;
  }
  for (const [symbol, page] of paid) {
    history.pay(
      symbol,
      page.rows.filter((row) => row.t <= history.end),
    );
  }
  return bars;
}

// Keeps a history up to date until the signal aborts. A request that fails is
// made again, and the bar it was for gets older in the meantime.
export async function followBars(options: FollowOptions): Promise<void> {
  const { history, clock, signal } = options;
  const logger = options.logger ?? silentLogger;
  while (!signal.aborted) {
    let wait = RETRY_MS;
    try {
      await catchUp(options);
      const due = history.end + history.intervalMs + BAR_DELAY_MS;
      wait = Math.max(RETRY_MS, due - clock.now());
    } catch (error) {
      if (signal.aborted) return;
      logger.warn("the bars could not be read", { error: messageOf(error) });
    }
    await clock.sleep(wait, signal).catch(() => {});
  }
}
