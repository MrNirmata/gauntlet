import type { Clock } from "../base/clock.ts";
import { GauntletError } from "../base/errors.ts";
import { type Fixed, toNumber } from "../base/fixed.ts";
import type { Prng } from "../base/prng.ts";
import type { BookSnapshot, Instrument } from "../market/types.ts";
import { type ExchangeEvent, viewFor } from "./events.ts";
import type { Exchange, Modified } from "./exchange.ts";
import {
  type Faults,
  HYPERLIQUID_LIMITS,
  type Latency,
  type Limits,
  Network,
  type Operation,
  RateLimiter,
  type RequestFault,
} from "./network.ts";
import type { OrderChange } from "./orders.ts";
import type {
  AccountState,
  OrderRequest,
  OrderState,
  Venue,
  VenueEvent,
} from "./types.ts";

export type SimVenueOptions = {
  readonly exchange: Exchange;
  // An open account of the exchange.
  readonly account: string;
  readonly clock: Clock;
  readonly prng: Prng;
  readonly name?: string;
  readonly latency?: Latency;
  readonly faults?: Faults;
  readonly timeoutMs?: number;
  readonly limits?: Limits;
};

type Screen = {
  // When it was true, and when it got here.
  readonly t: number;
  readonly at: number;
  readonly books: ReadonlyMap<string, BookSnapshot>;
  readonly marks: ReadonlyMap<string, Fixed>;
};

// The exchange sends a book at most this often.
const DATA_EVERY_MS = 500;
const MAX_SCREENS = 1000;
const MAX_LISTENERS = 100;

// One account's view of an exchange. Several of them on one exchange trade
// with each other. Requests take time and can fail. Market data can be late.
// The state of the account is read as it is, because a desk that was told of
// a timeout must be able to find out what happened.
export class SimVenue implements Venue {
  readonly name: string;
  readonly simulated = true;
  readonly #exchange: Exchange;
  readonly #account: string;
  readonly #clock: Clock;
  readonly #network: Network;
  readonly #delayed: boolean;
  readonly #listeners = new Set<(event: VenueEvent) => void>();
  readonly #stop: () => void;
  #screens: Screen[] = [];
  #changedAt: number | undefined;
  #capturedAt = Number.NEGATIVE_INFINITY;
  #deliverAt = Number.NEGATIVE_INFINITY;

  constructor(options: SimVenueOptions) {
    const { exchange, account, clock, prng } = options;
    this.name = options.name ?? "sim";
    this.#exchange = exchange;
    this.#account = account;
    this.#clock = clock;
    // Throws when the account does not exist.
    exchange.volume(account);
    this.#network = new Network({
      clock,
      prng,
      limiter: new RateLimiter(options.limits ?? HYPERLIQUID_LIMITS, () =>
        toNumber(exchange.volume(account)),
      ),
      ...(options.latency ? { latency: options.latency } : {}),
      ...(options.faults ? { faults: options.faults } : {}),
      ...(options.timeoutMs === undefined
        ? {}
        : { timeoutMs: options.timeoutMs }),
    });
    this.#delayed =
      options.latency?.data !== undefined ||
      (options.faults?.windows ?? []).some(
        (item) => item.kind === "stale-data",
      );
    this.#stop = exchange.onEvent((event) => this.#hear(event));
    this.#changedAt = clock.now();
  }

  // Stops listening to the exchange. Orders stay where they are.
  close(): void {
    this.#stop();
    this.#listeners.clear();
  }

  // Makes the next request of this kind fail this way.
  arrangeFault(operation: Operation, fault: RequestFault): void {
    this.#network.arrange(operation, fault);
  }

  instruments(): readonly Instrument[] {
    return this.#exchange.instruments;
  }

  book(symbol: string): BookSnapshot | undefined {
    if (!this.#lists(symbol)) return undefined;
    if (!this.#delayed) return this.liveBook(symbol);
    return this.#screen()?.books.get(symbol);
  }

  markPrice(symbol: string): Fixed | undefined {
    if (!this.#lists(symbol)) return undefined;
    if (!this.#delayed) return this.#exchange.markPrice(symbol);
    return this.#screen()?.marks.get(symbol);
  }

  account(): AccountState {
    this.#mayRead();
    return this.#exchange.account(this.#account);
  }

  openOrders(symbol?: string): readonly OrderState[] {
    this.#mayRead();
    return this.#exchange.openOrders(this.#account, symbol);
  }

  order(clientId: string): OrderState | undefined {
    this.#mayRead();
    return this.#exchange.order(this.#account, clientId);
  }

  // A rejected order is an answer and comes back as one. What throws is a
  // request without an answer: after a timeout the order may exist, and
  // sending it again with the same client id is safe.
  place(request: OrderRequest): Promise<OrderState> {
    return this.#send("place", () =>
      this.#exchange.place(this.#account, request),
    );
  }

  modify(clientId: string, change: OrderChange): Promise<Modified> {
    return this.#send("modify", () =>
      this.#exchange.modify(this.#account, clientId, change),
    );
  }

  cancel(clientId: string): Promise<OrderState> {
    return this.#send("cancel", () =>
      this.#exchange.cancel(this.#account, clientId),
    );
  }

  cancelAll(symbol?: string): Promise<number> {
    return this.#send("cancel", () =>
      this.#exchange.cancelAll(this.#account, symbol),
    );
  }

  setLeverage(symbol: string, leverage: number): Promise<void> {
    return this.#send("settings", () =>
      this.#exchange.setLeverage(this.#account, symbol, leverage),
    );
  }

  setIsolated(symbol: string, isolated: boolean): Promise<void> {
    return this.#send("settings", () =>
      this.#exchange.setIsolated(this.#account, symbol, isolated),
    );
  }

  transferMargin(symbol: string, amount: Fixed): Promise<void> {
    return this.#send("settings", () =>
      this.#exchange.transferMargin(this.#account, symbol, amount),
    );
  }

  scheduleCancel(at: number | undefined): Promise<void> {
    return this.#send("cancel", () =>
      this.#exchange.scheduleCancel(this.#account, at),
    );
  }

  subscribe(listener: (event: VenueEvent) => void): () => void {
    if (this.#listeners.size >= MAX_LISTENERS) {
      throw new GauntletError("limit-exceeded", "too many listeners");
    }
    // Two subscriptions of one function are two subscriptions.
    const own = (event: VenueEvent): void => listener(event);
    this.#listeners.add(own);
    return () => this.#listeners.delete(own);
  }

  // Runs before a request is carried out and before the account is read.
  protected refresh(): void {
    this.#exchange.advance();
  }

  protected liveBook(symbol: string): BookSnapshot {
    return this.#exchange.book(symbol);
  }

  #send<T>(operation: Operation, task: () => T): Promise<T> {
    return this.#network.request(operation, () => {
      this.refresh();
      return task();
    });
  }

  #mayRead(): void {
    if (this.#network.isDown("read")) {
      throw new GauntletError("unavailable", "the account cannot be read");
    }
    this.refresh();
  }

  #lists(symbol: string): boolean {
    return this.#exchange.instruments.some((item) => item.symbol === symbol);
  }

  #hear(event: ExchangeEvent): void {
    if (this.#delayed) {
      this.#changedAt = event.t;
      if (event.t - this.#capturedAt >= DATA_EVERY_MS) this.#capture(event.t);
    }
    if (this.#listeners.size === 0) return;
    for (const item of viewFor(this.#account, event)) this.#deliver(item);
  }

  #deliver(event: VenueEvent): void {
    const now = this.#clock.now();
    // Never before an earlier event.
    this.#deliverAt = Math.max(
      this.#deliverAt,
      now + this.#network.dataDelay(),
    );
    const tell = (): void => {
      for (const listener of [...this.#listeners]) listener(event);
    };
    if (this.#deliverAt <= now) tell();
    else this.#clock.sleep(this.#deliverAt - now).then(tell, () => {});
  }

  #capture(t: number): void {
    const books = new Map<string, BookSnapshot>();
    const marks = new Map<string, Fixed>();
    for (const { symbol } of this.#exchange.instruments) {
      books.set(symbol, { ...this.liveBook(symbol), t });
      const mark = this.#exchange.markPrice(symbol);
      if (mark !== undefined) marks.set(symbol, mark);
    }
    const arrives = t + this.#network.dataDelay();
    const at = Math.max(
      arrives,
      this.#network.staleUntil(t) ?? arrives,
      this.#screens.at(-1)?.at ?? arrives,
    );
    this.#screens.push({ t, at, books, marks });
    if (this.#screens.length > MAX_SCREENS) this.#screens.shift();
    this.#capturedAt = t;
    this.#changedAt = undefined;
  }

  // The newest picture that has arrived.
  #screen(): Screen | undefined {
    this.refresh();
    const now = this.#clock.now();
    const due = Math.max(
      this.#changedAt ?? Number.POSITIVE_INFINITY,
      this.#capturedAt + DATA_EVERY_MS,
    );
    // Nothing has happened since the last event, so the exchange still looks
    // as it did when the next picture was due.
    if (due <= now) this.#capture(due);
    let index = this.#screens.length - 1;
    while (index > 0 && (this.#screens[index] as Screen).at > now) index -= 1;
    if (index > 0) this.#screens = this.#screens.slice(index);
    return this.#screens[0];
  }
}
