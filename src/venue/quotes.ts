import { GauntletError } from "../base/errors.ts";
import { type Fixed, min, sub } from "../base/fixed.ts";
import type {
  BookLevel,
  BookSnapshot,
  Instrument,
  Side,
  Trade,
} from "../market/types.ts";
import type { ExchangeEvent } from "./events.ts";
import type { Exchange } from "./exchange.ts";
import { finestTick, roundSize } from "./rules.ts";

// One thing that happened in a market outside: recorded, live, or made up
// from a candle.
export type MarketUpdate =
  | { readonly type: "book"; readonly book: BookSnapshot }
  | { readonly type: "trade"; readonly trade: Trade }
  | {
      readonly type: "mark";
      readonly t: number;
      readonly symbol: string;
      readonly mark: Fixed;
      readonly oracle?: Fixed;
    }
  | {
      readonly type: "funding";
      readonly t: number;
      readonly symbol: string;
      readonly rate: number;
    };

export type QuoteFeedOptions = {
  readonly exchange: Exchange;
  // The account that holds the other side. It is opened here.
  readonly account?: string;
  // Size taken from a level stays gone this long, although the recorded
  // book, which never saw the trade, still shows it.
  readonly replenishMs?: number;
  // An update older than this, or this far ahead of the clock, is not used,
  // and a market without a newer one is halted. Absent: a recorded market is never stale.
  readonly maxAgeMs?: number;
  now(): number;
};

type Resting = {
  readonly clientId: string;
  readonly side: Side;
  readonly price: Fixed;
  size: Fixed;
};

type Guest = {
  readonly account: string;
  readonly clientId: string;
  readonly side: Side;
  readonly price: Fixed;
  // Resting beyond the visible depth. What stands before it is not known.
  unseen: boolean;
};

type Taken = { size: bigint; at: number };

type Side2<T> = { readonly buy: T; readonly sell: T };

type Quotes = {
  readonly instrument: Instrument;
  // The orders of the street at each price, first in the queue first.
  readonly street: Side2<Map<Fixed, Resting[]>>;
  readonly taken: Side2<Map<Fixed, Taken>>;
  readonly guests: Map<string, Guest>;
  // Worst visible price of each side.
  edge: { buy: Fixed | undefined; sell: Fixed | undefined };
  at: number | undefined;
};

export const STALE = "stale quote";
const DEFAULT_REPLENISH_MS = 10_000;
const MAX_LEVELS = 1000;
const SIDES = ["buy", "sell"] as const;

// Puts an outside market into the book of the exchange, as orders of one
// account. Everything else trades with them under the same rules as with
// anyone.
//
// The queue. An order that comes to rest stands behind what the last
// snapshot showed at its price. Trades take from the front. When a snapshot
// shows less than before, the missing size is taken from the back, behind
// our order, and size that is added goes to the back as well. So an order
// moves up only by trades that are known to have happened, and never by a
// cancel that may have been behind it.
export class QuoteFeed {
  readonly #exchange: Exchange;
  readonly #account: string;
  readonly #replenishMs: number;
  readonly #maxAgeMs: number | undefined;
  readonly #now: () => number;
  readonly #quotes = new Map<string, Quotes>();
  readonly #byId = new Map<string, Resting>();
  #orders = 0;
  #dropped = 0;

  constructor(options: QuoteFeedOptions) {
    this.#exchange = options.exchange;
    this.#account = options.account ?? "street";
    this.#replenishMs = options.replenishMs ?? DEFAULT_REPLENISH_MS;
    this.#maxAgeMs = options.maxAgeMs;
    this.#now = options.now;
    for (const instrument of options.exchange.instruments) {
      this.#quotes.set(instrument.symbol, {
        instrument,
        street: { buy: new Map(), sell: new Map() },
        taken: { buy: new Map(), sell: new Map() },
        guests: new Map(),
        edge: { buy: undefined, sell: undefined },
        at: undefined,
      });
    }
    options.exchange.onEvent((event) => this.#hear(event));
    options.exchange.openAccount(this.#account, "street");
    this.checkAge();
  }

  // Updates that were off in time, out of order, or for a halted market.
  get dropped(): number {
    return this.#dropped;
  }

  // When the last book that was used was taken.
  quotedAt(symbol: string): number | undefined {
    return this.#of(symbol).at;
  }

  // Halts every market whose quote is too old. Nothing fills on it then,
  // neither an order nor a trigger nor a liquidation.
  checkAge(): void {
    if (this.#maxAgeMs === undefined) return;
    for (const [symbol, { at }] of this.#quotes) {
      if (at !== undefined && this.#now() - at <= this.#maxAgeMs) continue;
      if (this.#exchange.haltReason(symbol) === undefined) {
        this.#exchange.halt(symbol, STALE);
      }
    }
  }

  // False when the update was not used.
  push(update: MarketUpdate): boolean {
    this.checkAge();
    const used = this.#push(update);
    if (!used) this.#dropped += 1;
    return used;
  }

  #push(update: MarketUpdate): boolean {
    switch (update.type) {
      case "book":
        return this.#book(update.book);
      case "trade":
        return this.#trade(update.trade);
      case "mark":
        if (this.#isOff(update.t)) return false;
        this.#exchange.pushMark(update.symbol, update.mark, update.oracle);
        return true;
      case "funding":
        if (this.#exchange.markPrice(update.symbol) === undefined) return false;
        this.#exchange.pushFunding(update.symbol, update.rate);
        return true;
    }
  }

  #book(book: BookSnapshot): boolean {
    const quotes = this.#of(book.symbol);
    checkBook(book, quotes.instrument);
    if (this.#isOff(book.t)) return false;
    if (quotes.at !== undefined && book.t < quotes.at) return false;
    const halted = this.#exchange.haltReason(book.symbol);
    if (halted !== undefined && halted !== STALE) return false;
    quotes.at = book.t;
    if (halted === STALE) this.#exchange.resume(book.symbol);
    const wanted = {
      buy: this.#wanted(quotes, "buy", book.bids),
      sell: this.#wanted(quotes, "sell", book.asks),
    };
    // What is gone goes first, on both sides. The book in between then never
    // has the street trading with itself.
    for (const side of SIDES) {
      const edge = (side === "buy" ? book.bids : book.asks).at(-1)?.price;
      quotes.edge[side] = edge;
      for (const [price, orders] of [...quotes.street[side]]) {
        const visible =
          edge !== undefined &&
          (side === "buy" ? price >= edge : price <= edge);
        if (!visible && this.#hasGuest(quotes, side, price)) continue;
        this.#shrink(orders, visible ? (wanted[side].get(price) ?? 0n) : 0n);
      }
    }
    for (const side of SIDES) {
      for (const [price, size] of wanted[side]) {
        const more = size - total(quotes.street[side].get(price));
        if (more > 0n) this.#rest(quotes, side, price, more as Fixed);
        this.#reveal(quotes, side, price);
      }
    }
    return true;
  }

  // A trade that happened outside. It takes what stands first at its price,
  // which may be one of ours.
  #trade(trade: Trade): boolean {
    const quotes = this.#of(trade.symbol);
    const size = roundSize(quotes.instrument, trade.size);
    if (trade.price <= 0n || trade.price % finestTick(quotes.instrument)) {
      throw new GauntletError("invalid-argument", "a trade at no valid price");
    }
    if (size <= 0n || this.#isOff(trade.t)) return false;
    if (this.#exchange.haltReason(trade.symbol) !== undefined) return false;
    // The print says that better prices than its own were gone by then.
    const hit = trade.side === "buy" ? "sell" : "buy";
    for (const [price, orders] of [...quotes.street[hit]]) {
      const better = hit === "buy" ? price > trade.price : price < trade.price;
      if (better) this.#shrink(orders, 0n);
    }
    this.#send(trade.symbol, trade.side, trade.price, size, "ioc");
    return true;
  }

  #wanted(
    quotes: Quotes,
    side: Side,
    levels: readonly BookLevel[],
  ): Map<Fixed, Fixed> {
    const taken = quotes.taken[side];
    for (const [price, { at }] of taken) {
      if (this.#now() - at >= this.#replenishMs) taken.delete(price);
    }
    const result = new Map<Fixed, Fixed>();
    for (const { price, size } of levels) {
      const left = size - (taken.get(price)?.size ?? 0n);
      const lots = left > 0n ? roundSize(quotes.instrument, left as Fixed) : 0n;
      if (lots > 0n) result.set(price, lots as Fixed);
    }
    return result;
  }

  // From the back of the queue.
  #shrink(orders: readonly Resting[], target: bigint): void {
    let excess = total(orders) - target;
    for (const order of [...orders].reverse()) {
      if (excess <= 0n) return;
      const cut = min(order.size, excess as Fixed);
      excess -= cut;
      if (cut === order.size) {
        this.#exchange.cancel(this.#account, order.clientId);
        continue;
      }
      const known = this.#exchange.order(this.#account, order.clientId);
      if (!known) continue;
      this.#exchange.modify(this.#account, order.clientId, {
        size: sub(known.request.size, cut),
      });
    }
  }

  #rest(quotes: Quotes, side: Side, price: Fixed, size: Fixed): void {
    this.#send(quotes.instrument.symbol, side, price, size, "gtc");
  }

  #send(
    symbol: string,
    side: Side,
    price: Fixed,
    size: Fixed,
    tif: "gtc" | "ioc",
  ): void {
    this.#orders += 1;
    this.#exchange.place(this.#account, {
      clientId: `s${this.#orders}`,
      symbol,
      side,
      size,
      price,
      tif,
      reduceOnly: false,
    });
  }

  // A level that comes into view stood there before we could see it. Our
  // order goes behind all of it.
  #reveal(quotes: Quotes, side: Side, price: Fixed): void {
    for (const guest of [...quotes.guests.values()]) {
      if (!guest.unseen || guest.side !== side || guest.price !== price) {
        continue;
      }
      guest.unseen = false;
      this.#exchange.requeue(guest.account, guest.clientId);
    }
  }

  #hasGuest(quotes: Quotes, side: Side, price: Fixed): boolean {
    for (const guest of quotes.guests.values()) {
      if (guest.side === side && guest.price === price) return true;
    }
    return false;
  }

  // What the exchange did with the orders, ours and theirs.
  #hear(event: ExchangeEvent): void {
    if (event.type === "order") {
      const { request, status, orderId } = event.order;
      const quotes = this.#quotes.get(request.symbol);
      if (!quotes) return;
      const resting = status === "open" && request.tif !== "ioc";
      if (event.account !== this.#account) {
        const known = quotes.guests.get(orderId);
        if (!resting) quotes.guests.delete(orderId);
        else if (known?.price !== request.price) {
          const edge = quotes.edge[request.side];
          quotes.guests.set(orderId, {
            account: event.account,
            clientId: request.clientId,
            side: request.side,
            price: request.price,
            unseen:
              edge === undefined ||
              (request.side === "buy"
                ? request.price < edge
                : request.price > edge),
          });
        }
        return;
      }
      this.#track(quotes, event.remaining, resting, request);
      return;
    }
    if (event.type !== "trade" || event.kind !== "book") return;
    // Size that somebody here took from the street.
    const maker = event.taker === "buy" ? event.seller : event.buyer;
    if (maker.account !== this.#account) return;
    const side = event.taker === "buy" ? "sell" : "buy";
    const taken = this.#of(event.symbol).taken[side];
    const before = taken.get(event.price)?.size ?? 0n;
    taken.set(event.price, { size: before + event.size, at: event.t });
  }

  #track(
    quotes: Quotes,
    remaining: Fixed,
    resting: boolean,
    request: { clientId: string; side: Side; price: Fixed },
  ): void {
    const { clientId, side, price } = request;
    const levels = quotes.street[side];
    const known = this.#byId.get(clientId);
    if (known) {
      known.size = remaining;
      if (resting) return;
      this.#byId.delete(clientId);
      const left = (levels.get(price) ?? []).filter((order) => order !== known);
      if (left.length === 0) levels.delete(price);
      else levels.set(price, left);
      return;
    }
    if (!resting) return;
    const order: Resting = { clientId, side, price, size: remaining };
    this.#byId.set(clientId, order);
    levels.set(price, [...(levels.get(price) ?? []), order]);
  }

  // One book from far ahead would be the newest until its time comes. It
  // would keep out all that follow, and the market would never look stale.
  #isOff(t: number): boolean {
    return (
      this.#maxAgeMs !== undefined && Math.abs(this.#now() - t) > this.#maxAgeMs
    );
  }

  #of(symbol: string): Quotes {
    const quotes = this.#quotes.get(symbol);
    if (!quotes) throw new GauntletError("not-found", `no market ${symbol}`);
    return quotes;
  }
}

function total(orders: readonly Resting[] | undefined): bigint {
  let size = 0n;
  for (const order of orders ?? []) size += order.size;
  return size;
}

// A crossed or unsorted book is a broken feed and not a market.
function checkBook(book: BookSnapshot, instrument: Instrument): void {
  const bad = (reason: string): never => {
    throw new GauntletError(
      "invalid-argument",
      `book of ${book.symbol}: ${reason}`,
    );
  };
  if (!Number.isFinite(book.t)) bad("no time");
  const tick = finestTick(instrument);
  for (const side of SIDES) {
    const levels = side === "buy" ? book.bids : book.asks;
    if (levels.length > MAX_LEVELS) bad(`more than ${MAX_LEVELS} levels`);
    for (const [index, level] of levels.entries()) {
      if (level.price <= 0n || level.price % tick !== 0n) bad("bad price");
      if (level.size < 0n) bad("negative size");
      const before = levels[index - 1];
      if (
        before &&
        (side === "buy"
          ? level.price >= before.price
          : level.price <= before.price)
      ) {
        bad("levels out of order");
      }
    }
  }
  const [bid, ask] = [book.bids[0], book.asks[0]];
  if (bid && ask && bid.price >= ask.price) bad("crossed");
}
