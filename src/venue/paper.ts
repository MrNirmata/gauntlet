import type { Clock } from "../base/clock.ts";
import type { Fixed } from "../base/fixed.ts";
import type { Prng } from "../base/prng.ts";
import type { BookSnapshot } from "../market/types.ts";
import type { ExchangeEvent } from "./events.ts";
import { Exchange } from "./exchange.ts";
import type { Faults, Latency, Limits } from "./network.ts";
import { type MarketUpdate, QuoteFeed } from "./quotes.ts";
import type { FeeSchedule, MarketSpec } from "./rules.ts";
import { SimVenue } from "./sim.ts";

export type PaperVenueOptions = {
  readonly clock: Clock;
  readonly prng: Prng;
  readonly markets: readonly MarketSpec[];
  readonly deposit: Fixed;
  // The oldest quote that still fills an order.
  readonly maxQuoteAgeMs: number;
  readonly replenishMs?: number;
  readonly fees?: FeeSchedule;
  readonly latency?: Latency;
  readonly faults?: Faults;
  readonly timeoutMs?: number;
  readonly limits?: Limits;
  readonly onEvent?: (event: ExchangeEvent) => void;
};

const ACCOUNT = "paper";

// Trades on paper against a live market. Whoever holds the connection to the
// real exchange pushes what it reads in here, and nothing goes back: this
// module has no socket. Clearing, margin, and liquidation are those of the
// simulated exchange, because it is one, with the live quotes as its only
// other participant.
export class PaperVenue extends SimVenue {
  readonly exchange: Exchange;
  readonly #feed: QuoteFeed;

  constructor(options: PaperVenueOptions) {
    const { clock } = options;
    const exchange = new Exchange({
      clock,
      markets: options.markets,
      pricing: "external",
      // A loss beyond the deposit is closed against the street.
      insuranceFund: 0n as Fixed,
      ...(options.fees ? { fees: options.fees } : {}),
      ...(options.onEvent ? { onEvent: options.onEvent } : {}),
    });
    exchange.openAccount(ACCOUNT);
    exchange.deposit(ACCOUNT, options.deposit);
    const feed = new QuoteFeed({
      exchange,
      now: () => clock.now(),
      maxAgeMs: options.maxQuoteAgeMs,
      ...(options.replenishMs === undefined
        ? {}
        : { replenishMs: options.replenishMs }),
    });
    super({
      exchange,
      account: ACCOUNT,
      clock,
      prng: options.prng,
      name: "paper",
      ...(options.latency ? { latency: options.latency } : {}),
      ...(options.faults ? { faults: options.faults } : {}),
      ...(options.timeoutMs === undefined
        ? {}
        : { timeoutMs: options.timeoutMs }),
      ...(options.limits ? { limits: options.limits } : {}),
    });
    this.exchange = exchange;
    this.#feed = feed;
  }

  // A book, a trade, a mark price, or a funding rate, as the live market
  // sent it. False when it was too old or out of order and was not used. Not
  // to be called from a listener of this venue: the feed has not yet heard
  // what the event before did to its orders.
  push(update: MarketUpdate): boolean {
    return this.#feed.push(update);
  }

  get droppedUpdates(): number {
    return this.#feed.dropped;
  }

  // An order that arrives when the last quote is too old finds the market
  // halted.
  protected override refresh(): void {
    this.#feed.checkAge();
    super.refresh();
  }

  // Dated by the quote and not by the moment somebody looks at it.
  protected override liveBook(symbol: string): BookSnapshot {
    const book = this.exchange.book(symbol);
    return { ...book, t: this.#feed.quotedAt(symbol) ?? book.t };
  }
}
