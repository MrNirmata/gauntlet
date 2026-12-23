import { GauntletError } from "../base/errors.ts";
import {
  type AssetContext,
  decodeAssetContext,
  decodeBook,
  decodeCandle,
  decodeTrades,
  readArray,
  readName,
  readObject,
} from "./decode.ts";
import { type CandleInterval, intervalMs } from "./interval.ts";
import type { BookSnapshot, Candle, Trade } from "./types.ts";

export type Feed =
  | { readonly type: "trades"; readonly symbol: string }
  | {
      readonly type: "l2Book";
      readonly symbol: string;
      // 5 levels a side about twice a second, or 20 about every 18 seconds.
      // Those are measured, in December 2026. The documentation gives the
      // rate of the first for both and does not have the switch, which shows
      // in the server's acknowledgement as "fast".
      readonly depth: "fast" | "full";
    }
  | {
      readonly type: "candle";
      readonly symbol: string;
      readonly interval: CandleInterval;
    }
  | { readonly type: "activeAssetCtx"; readonly symbol: string };

export type FeedType = Feed["type"];
export type FeedOf<K extends FeedType> = Extract<Feed, { readonly type: K }>;

export type CandleUpdate = {
  readonly symbol: string;
  readonly interval: CandleInterval;
  readonly candle: Candle;
  // Set on the last state of a candle, which is sent once more when the next
  // one has started. Not sent when that state may have been missed.
  readonly closed: boolean;
};

export type FeedValues = {
  readonly trades: Trade;
  readonly l2Book: BookSnapshot;
  readonly candle: CandleUpdate;
  readonly activeAssetCtx: AssetContext;
};

export type GapReason =
  // The connection was down, and what was sent in the meantime is lost.
  | "reconnect"
  // The reader was slower than the feed, and the oldest events were dropped.
  | "overflow"
  // A message came that does not decode.
  | "undecodable"
  // Candles without any update, which is also how a candle without a trade
  // looks.
  | "skipped";

export type Gap = {
  readonly type: "gap";
  readonly reason: GapReason;
  // On the exchange's clock where the feed has one, otherwise on ours.
  readonly from: number;
  readonly to: number;
  // Events that were here and were thrown away. 0 when they never arrived.
  readonly dropped: number;
};

export type FeedEvent<T> =
  | {
      readonly type: "data";
      readonly value: T;
      readonly t: number;
      readonly receivedAt: number;
    }
  | Gap
  // Nothing came for longer than the feed should be quiet, or the connection
  // is gone. The last value is old. Sent once, until data comes again.
  | {
      readonly type: "silent";
      readonly reason: "disconnected" | "quiet";
      readonly t: number;
    };

// Turns the messages of one feed into events, and knows what it has seen, so
// that what a reconnect repeats is not passed on twice and what it skipped is
// marked.
export type FeedTracker<T> = {
  accept(data: unknown, now: number): FeedEvent<T>[];
  // The connection was lost.
  interrupt(now: number): void;
};

// A new subscription gets the last 30 trades first. This is far more, so a
// trade can only be repeated while its key is still here.
const REMEMBERED_TRADES = 4096;

function gap(reason: GapReason, from: number, to: number): Gap {
  return { type: "gap", reason, from, to: Math.max(from, to), dropped: 0 };
}

class TradeTracker implements FeedTracker<Trade> {
  readonly #symbol: string;
  readonly #seen = new Set<string>();
  #last: number | undefined;
  #interrupted = false;

  constructor(symbol: string) {
    this.#symbol = symbol;
  }

  accept(data: unknown, now: number): FeedEvent<Trade>[] {
    const trades = decodeTrades(data, this.#symbol);
    const first = trades[0];
    if (first === undefined) return [];
    const events: FeedEvent<Trade>[] = [];
    let repeated = false;
    let last = this.#last ?? first.t;
    for (const trade of trades) {
      const key = `${trade.t}:${trade.id}`;
      if (this.#seen.has(key)) {
        repeated = true;
        continue;
      }
      this.#seen.add(key);
      last = Math.max(last, trade.t);
      events.push({ type: "data", value: trade, t: trade.t, receivedAt: now });
    }
    // The first message after a reconnect is the most recent trades in a row.
    // One that was seen before proves that nothing between it and the rest is
    // missing.
    if (this.#interrupted && !repeated && this.#last !== undefined) {
      events.unshift(gap("reconnect", this.#last, first.t));
    }
    this.#interrupted = false;
    this.#last = last;
    // A Set gives its keys back in the order they went in.
    for (const key of this.#seen) {
      if (this.#seen.size <= REMEMBERED_TRADES) break;
      this.#seen.delete(key);
    }
    return events;
  }

  interrupt(): void {
    this.#interrupted = true;
  }
}

class BookTracker implements FeedTracker<BookSnapshot> {
  readonly #symbol: string;
  #last: number | undefined;
  #interrupted = false;

  constructor(symbol: string) {
    this.#symbol = symbol;
  }

  accept(data: unknown, now: number): FeedEvent<BookSnapshot>[] {
    const book = decodeBook(data, this.#symbol);
    if (this.#last !== undefined && book.t <= this.#last) return [];
    const events: FeedEvent<BookSnapshot>[] = [];
    if (this.#interrupted && this.#last !== undefined) {
      events.push(gap("reconnect", this.#last, book.t));
    }
    this.#interrupted = false;
    this.#last = book.t;
    events.push({ type: "data", value: book, t: book.t, receivedAt: now });
    return events;
  }

  interrupt(): void {
    this.#interrupted = true;
  }
}

class CandleTracker implements FeedTracker<CandleUpdate> {
  readonly #symbol: string;
  readonly #interval: CandleInterval;
  #current: Candle | undefined;
  #interrupted = false;

  constructor(symbol: string, interval: CandleInterval) {
    this.#symbol = symbol;
    this.#interval = interval;
  }

  accept(data: unknown, now: number): FeedEvent<CandleUpdate>[] {
    const next = decodeCandle(data, this.#symbol, this.#interval);
    const current = this.#current;
    const step = intervalMs(this.#interval);
    const events: FeedEvent<CandleUpdate>[] = [];
    const push = (candle: Candle, closed: boolean): void => {
      const { t } = candle;
      const value = {
        symbol: this.#symbol,
        interval: this.#interval,
        candle,
        closed,
      };
      events.push({ type: "data", value, t, receivedAt: now });
    };
    if (current !== undefined) {
      // A server that is behind the one before the reconnect.
      const older =
        next.t < current.t ||
        (next.t === current.t && next.trades < current.trades);
      if (older) return [];
      const moved = next.t > current.t;
      if (this.#interrupted) {
        events.push(gap("reconnect", current.t, next.t));
      } else if (moved) {
        push(current, true);
        if (next.t > current.t + step) {
          events.push(gap("skipped", current.t + step, next.t));
        }
      } else if (
        next.trades === current.trades &&
        next.close === current.close &&
        next.volume === current.volume
      ) {
        return [];
      }
    }
    this.#interrupted = false;
    this.#current = next;
    push(next, false);
    return events;
  }

  interrupt(): void {
    this.#interrupted = true;
  }
}

class ContextTracker implements FeedTracker<AssetContext> {
  readonly #symbol: string;
  #last: number | undefined;
  #interrupted = false;

  constructor(symbol: string) {
    this.#symbol = symbol;
  }

  accept(data: unknown, now: number): FeedEvent<AssetContext>[] {
    const context = decodeAssetContext(
      this.#symbol,
      readObject(data, "activeAssetCtx").ctx,
    );
    const events: FeedEvent<AssetContext>[] = [];
    if (this.#interrupted && this.#last !== undefined) {
      events.push(gap("reconnect", this.#last, now));
    }
    this.#interrupted = false;
    this.#last = now;
    events.push({ type: "data", value: context, t: now, receivedAt: now });
    return events;
  }

  interrupt(): void {
    this.#interrupted = true;
  }
}

export const TRACKERS: {
  readonly [K in FeedType]: (feed: FeedOf<K>) => FeedTracker<FeedValues[K]>;
} = {
  trades: ({ symbol }) => new TradeTracker(symbol),
  l2Book: ({ symbol }) => new BookTracker(symbol),
  candle: ({ symbol, interval }) => new CandleTracker(symbol, interval),
  activeAssetCtx: ({ symbol }) => new ContextTracker(symbol),
};

// The subscription as the exchange writes it.
export function wireOf(feed: Feed): Readonly<Record<string, string | boolean>> {
  const wire = { type: feed.type, coin: feed.symbol };
  if (feed.type === "candle") return { ...wire, interval: feed.interval };
  if (feed.type === "l2Book") return { ...wire, fast: feed.depth === "fast" };
  return wire;
}

// How long each feed can be quiet while all is well.
export function silentAfterMs(feed: Feed): number {
  switch (feed.type) {
    case "l2Book":
      return feed.depth === "fast" ? 5_000 : 60_000;
    case "activeAssetCtx":
      return 30_000;
    // No trade for an hour is normal on some symbols.
    case "trades":
    case "candle":
      return Number.POSITIVE_INFINITY;
  }
}

// The two depths of a book have one key, because their messages cannot be told
// apart.

export function keyOfWire(value: unknown): string {
  const row = readObject(value, "subscription");
  const interval = row.type === "candle" ? String(row.interval) : "";
  return `${String(row.type)}|${String(row.coin)}|${interval}`;
}

// Which feed a message belongs to. Undefined for a channel that is not one of
// ours, and for a list with nothing in it.
export function keyOfMessage(
  channel: string,
  data: unknown,
): string | undefined {
  switch (channel) {
    case "trades": {
      const first = readArray(data, "trades")[0];
      if (first === undefined) return undefined;
      const coin = readName(readObject(first, "trade").coin, "trade.coin");
      return keyOfWire({ type: channel, coin });
    }
    case "candle": {
      const { s, i } = readObject(data, "candle");
      return keyOfWire({ type: channel, coin: s, interval: i });
    }
    case "l2Book":
    case "activeAssetCtx": {
      const { coin } = readObject(data, channel);
      return keyOfWire({ type: channel, coin });
    }
    default:
      return undefined;
  }
}

// Holds events for one reader. When it is full the oldest one goes, because
// the newest price is the one that matters, and the reader finds a gap in the
// place of everything that went.
export class FeedBuffer<T> {
  readonly #capacity: number;
  readonly #events: FeedEvent<T>[] = [];
  #lost: Gap | undefined;
  #reader:
    | {
        resolve(result: IteratorResult<FeedEvent<T>, undefined>): void;
        reject(error: GauntletError): void;
      }
    | undefined;
  #end: { readonly error: GauntletError | undefined } | undefined;

  constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new GauntletError(
        "invalid-argument",
        "a buffer holds at least one event",
      );
    }
    this.#capacity = capacity;
  }

  get size(): number {
    return this.#events.length;
  }

  push(event: FeedEvent<T>): void {
    if (this.#end !== undefined) return;
    const reader = this.#reader;
    if (reader !== undefined) {
      this.#reader = undefined;
      reader.resolve({ value: event, done: false });
      return;
    }
    this.#events.push(event);
    if (this.#events.length <= this.#capacity) return;
    const oldest = this.#events.shift() as FeedEvent<T>;
    const from = oldest.type === "gap" ? oldest.from : oldest.t;
    const to = oldest.type === "gap" ? oldest.to : oldest.t;
    const dropped =
      oldest.type === "gap" ? oldest.dropped : oldest.type === "data" ? 1 : 0;
    this.#lost = {
      type: "gap",
      reason: "overflow",
      from: Math.min(this.#lost?.from ?? from, from),
      to: Math.max(this.#lost?.to ?? to, to),
      dropped: (this.#lost?.dropped ?? 0) + dropped,
    };
  }

  // What is here already can still be read.
  end(error?: GauntletError): void {
    if (this.#end !== undefined) return;
    this.#end = { error };
    const reader = this.#reader;
    this.#reader = undefined;
    if (reader === undefined) return;
    if (error) reader.reject(error);
    else reader.resolve({ value: undefined, done: true });
  }

  async next(): Promise<IteratorResult<FeedEvent<T>, undefined>> {
    const lost = this.#lost;
    if (lost !== undefined) {
      this.#lost = undefined;
      return { value: lost, done: false };
    }
    const event = this.#events.shift();
    if (event !== undefined) return { value: event, done: false };
    if (this.#end?.error) throw this.#end.error;
    if (this.#end) return { value: undefined, done: true };
    if (this.#reader !== undefined) {
      throw new GauntletError("invalid-argument", "a feed has one reader");
    }
    return new Promise((resolve, reject) => {
      this.#reader = { resolve, reject };
    });
  }
}
