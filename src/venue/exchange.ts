import type { Clock } from "../base/clock.ts";
import { GauntletError, invariant } from "../base/errors.ts";
import { type Fixed, neg, ZERO } from "../base/fixed.ts";
import type { BookSnapshot, Instrument } from "../market/types.ts";
import { freeMargin } from "./admission.ts";
import { ClearingHouse } from "./clearing.ts";
import type { ExchangeEvent, ExchangeEventBody } from "./events.ts";
import {
  type AccountKind,
  type Audit,
  initialMargin,
  Ledger,
  slotOf,
} from "./ledger.ts";
import {
  crossEquity,
  isolatedEquity,
  markNotional,
  maxLeverageAt,
} from "./margin.ts";
import { FUNDING_CAP, fundingRate, Market } from "./market.ts";
import { type OrderChange, OrderDesk } from "./orders.ts";
import {
  checkMarkets,
  type FeeSchedule,
  HYPERLIQUID_FEES,
  type MarketSpec,
} from "./rules.ts";
import { type ExchangeState, stateOf } from "./state.ts";
import { feeRates, type Order, Trader, Volume } from "./trader.ts";
import type {
  AccountState,
  OrderRequest,
  OrderState,
  RejectReason,
} from "./types.ts";
import { accountState, transferRequirement, withdrawable } from "./view.ts";

const DAY_MS = 86_400_000;
const PREMIUM_SAMPLE_MS = 5000;
const MIN_CANCEL_DELAY_MS = 5000;
const MAX_SCHEDULED_CANCELS = 10;
const MAX_ACCOUNTS = 10_000;
const MAX_BOOK_DEPTH = 1000;
const DEFAULT_BOOK_DEPTH = 20;
const DEFAULT_PRICE_BAND = 0.95;

export const VAULT = "vault";

export type ExchangeOptions = {
  readonly clock: Clock;
  readonly markets: readonly MarketSpec[];
  // "internal": pushOracle, and the exchange works out mark and funding from
  // its own book. "external": pushMark and pushFunding say what they are.
  readonly pricing: "internal" | "external";
  // What the vault starts with.
  readonly insuranceFund: Fixed;
  readonly fees?: FeeSchedule;
  // Furthest an order price may be from the oracle, as a fraction of it.
  readonly priceBand?: number;
  // Hears every event from the first one on. A log for replay starts here.
  readonly onEvent?: (event: ExchangeEvent) => void;
};

export type Modified = {
  readonly order: OrderState;
  // Set when the change was refused. The order is then as it was.
  readonly reject?: RejectReason;
};

// The simulated exchange. Every command runs to its end before the next one
// starts, and what is due on the clock runs before a command does. The clock
// is only read, never waited for, so the same commands at the same times
// write the same events.
export class Exchange {
  readonly #clock: Clock;
  readonly #internal: boolean;
  readonly #fees: FeeSchedule;
  readonly #markets: readonly Market<Order>[];
  readonly #ledger: Ledger;
  readonly #desk: OrderDesk;
  readonly #clearing: ClearingHouse;
  readonly #traders = new Map<string, Trader>();
  readonly #vault: Trader;
  readonly #holders: readonly Set<Trader>[];
  readonly #touched = new Set<Trader>();
  readonly #scheduled = new Set<Trader>();
  readonly #volume = new Volume();
  readonly #listeners = new Set<(event: ExchangeEvent) => void>();
  readonly #nextFunding: number[];
  #pending: ExchangeEvent[] = [];
  #flushing = false;
  #now: number;
  #seq = 0;
  #nextSample: number;
  #nextDay: number;
  #due = 0;

  constructor(options: ExchangeOptions) {
    const { markets } = options;
    checkMarkets(markets);
    if (options.insuranceFund < 0n) {
      throw new GauntletError(
        "invalid-config",
        "the insurance fund is negative",
      );
    }
    if (options.onEvent) this.#listeners.add(options.onEvent);
    this.#clock = options.clock;
    this.#internal = options.pricing === "internal";
    this.#fees = options.fees ?? HYPERLIQUID_FEES;
    this.#now = options.clock.now();
    this.#nextSample = nextAfter(this.#now, PREMIUM_SAMPLE_MS);
    this.#nextDay = nextAfter(this.#now, DAY_MS);
    this.#nextFunding = markets.map((market) =>
      nextAfter(this.#now, market.instrument.fundingIntervalMs),
    );
    this.#markets = markets.map((spec, index) => new Market(index, spec));
    this.#ledger = new Ledger(
      markets.map((market) => market.instrument.maxLeverage),
    );
    this.#holders = markets.map(() => new Set<Trader>());
    const floor = {
      ledger: this.#ledger,
      markets: this.#markets,
      priceBand: options.priceBand ?? DEFAULT_PRICE_BAND,
      holders: this.#holders,
      touched: this.#touched,
      onVolume: (value: Fixed) => this.#volume.add(value, true),
      now: () => this.#now,
      emit: (event: ExchangeEventBody) => this.#emit(event),
    };
    this.#desk = new OrderDesk(floor);
    this.#vault = this.#open(VAULT, "vault");
    this.#clearing = new ClearingHouse(floor, this.#desk, this.#vault);
    this.#deposit(this.#vault, options.insuranceFund);
    this.#plan();
    this.#flush();
  }

  // Runs what is due: scheduled cancels, premium samples, funding, the end
  // of the day. Each at the time it was due and not at the time of the call.
  advance(): void {
    this.#run(() => {});
  }

  openAccount(
    id: string,
    kind: Exclude<AccountKind, "vault"> = "trader",
  ): void {
    this.#run(() => {
      if (typeof id !== "string" || id.length === 0) {
        throw new GauntletError("invalid-argument", "an account needs an id");
      }
      if (this.#traders.size >= MAX_ACCOUNTS) {
        throw new GauntletError("limit-exceeded", "too many accounts");
      }
      this.#open(id, kind);
    });
  }

  deposit(id: string, amount: Fixed): void {
    this.#run(() => {
      if (amount <= 0n) bad("a deposit is above zero");
      this.#deposit(this.#trader(id), amount);
    });
  }

  // What is left has to cover the initial margin and a tenth of the open
  // notional.
  withdraw(id: string, amount: Fixed): void {
    this.#run(() => {
      if (amount <= 0n) bad("a withdrawal is above zero");
      const trader = this.#trader(id);
      if (
        trader.kind === "trader" &&
        amount > withdrawable(trader, this.#markets)
      ) {
        throw new GauntletError("denied", "the collateral is in use");
      }
      this.#deposit(trader, neg(amount));
    });
  }

  // Into an isolated position, or out of it when negative.
  transferMargin(id: string, symbol: string, amount: Fixed): void {
    this.#run(() => {
      const trader = this.#trader(id);
      const market = this.#market(symbol);
      const slot = slotOf(trader.account, market.index);
      if (!slot.isolated || slot.size === 0n) {
        bad(`no isolated position in ${symbol}`);
      }
      if (amount === 0n) return;
      if (amount > 0n) {
        if (amount > freeMargin(trader, this.#markets)) {
          throw new GauntletError("denied", "not enough free margin");
        }
      } else {
        const value = markNotional(slot, market);
        const left = isolatedEquity(slot, market) + amount;
        if (
          left < transferRequirement(value, initialMargin(value, slot.leverage))
        ) {
          throw new GauntletError("denied", "the position needs its margin");
        }
      }
      this.#moveMargin(trader, market, amount);
    });
  }

  // Lowering the leverage of an isolated position moves the missing margin
  // in. Raising it frees margin only for a cross position: what an isolated
  // one has stays until it is transferred.
  setLeverage(id: string, symbol: string, leverage: number): void {
    this.#run(() => {
      const trader = this.#trader(id);
      const market = this.#market(symbol);
      const slot = slotOf(trader.account, market.index);
      const { maxLeverage } = market.instrument;
      if (
        !Number.isInteger(leverage) ||
        leverage < 1 ||
        leverage > maxLeverage
      ) {
        bad(`leverage is an integer from 1 to ${maxLeverage}`);
      }
      if (leverage === slot.leverage) return;
      if (
        slot.size !== 0n &&
        leverage > maxLeverageAt(market.tiers, markNotional(slot, market))
      ) {
        throw new GauntletError(
          "denied",
          "the position is too large for this leverage",
        );
      }
      const before = slot.leverage;
      let missing = 0n;
      if (slot.isolated && slot.size !== 0n && leverage < before) {
        const needed = initialMargin(markNotional(slot, market), leverage);
        missing = needed - isolatedEquity(slot, market);
      }
      slot.leverage = leverage;
      const free = leverage < before ? freeMargin(trader, this.#markets) : ZERO;
      if (leverage < before && free < (missing > 0n ? missing : 0n)) {
        slot.leverage = before;
        throw new GauntletError(
          "denied",
          "not enough free margin for this leverage",
        );
      }
      this.#reportSlot(trader, market);
      if (missing > 0n) this.#moveMargin(trader, market, missing as Fixed);
    });
  }

  setIsolated(id: string, symbol: string, isolated: boolean): void {
    this.#run(() => {
      const trader = this.#trader(id);
      const market = this.#market(symbol);
      const slot = slotOf(trader.account, market.index);
      if (slot.isolated === isolated) return;
      const busy = [...trader.open].some((order) => order.market === market);
      if (slot.size !== 0n || busy) {
        throw new GauntletError(
          "conflict",
          `${symbol} has a position or open orders`,
        );
      }
      slot.isolated = isolated;
      this.#reportSlot(trader, market);
    });
  }

  place(id: string, request: OrderRequest): OrderState {
    return this.#run(() =>
      this.#desk.submit(this.#trader(id), request).state(),
    );
  }

  modify(id: string, clientId: string, change: OrderChange): Modified {
    return this.#run(() => {
      const order = this.#order(id, clientId);
      if (!order.live) {
        throw new GauntletError("conflict", `order ${clientId} is finished`);
      }
      const reject = this.#desk.modify(order, change);
      return { order: order.state(), ...(reject ? { reject } : {}) };
    });
  }

  // Behind every order at its price. For a feed that learns only later what
  // stood there first.
  requeue(id: string, clientId: string): void {
    this.#run(() => this.#desk.requeue(this.#order(id, clientId)));
  }

  // Cancelling an order that is finished changes nothing and returns it.
  cancel(id: string, clientId: string): OrderState {
    return this.#run(() => {
      const order = this.#order(id, clientId);
      if (order.live) this.#desk.cancel(order, "user");
      return order.state();
    });
  }

  cancelAll(id: string, symbol?: string): number {
    return this.#run(() => {
      if (symbol !== undefined) this.#market(symbol);
      return this.#cancelAll(this.#trader(id), symbol, "user");
    });
  }

  // The dead man's switch. Cancels everything at that time unless it is set
  // again before. Undefined takes it back.
  scheduleCancel(id: string, at: number | undefined): void {
    this.#run(() => {
      const trader = this.#trader(id);
      if (at !== undefined) {
        if (!(at >= this.#now + MIN_CANCEL_DELAY_MS) || !Number.isFinite(at)) {
          bad(`a scheduled cancel is at least ${MIN_CANCEL_DELAY_MS} ms ahead`);
        }
        const day = Math.floor(this.#now / DAY_MS);
        if (
          trader.cancelDay === day &&
          trader.cancelsUsed >= MAX_SCHEDULED_CANCELS
        ) {
          throw new GauntletError(
            "limit-exceeded",
            `${MAX_SCHEDULED_CANCELS} scheduled cancels have run today`,
          );
        }
        this.#scheduled.add(trader);
      } else {
        this.#scheduled.delete(trader);
      }
      trader.cancelAt = at;
      this.#plan();
      this.#emit({
        type: "schedule-cancel",
        account: id,
        ...(at === undefined ? {} : { at }),
      });
    });
  }

  // A new oracle price, and the mark price that follows from it. elsewhere
  // is the median of the perp prices on other exchanges, if there is one.
  pushOracle(symbol: string, price: Fixed, elsewhere?: Fixed): void {
    this.#run(() => {
      if (!this.#internal) bad("the mark price of this exchange is external");
      if (price <= 0n) bad("an oracle price is above zero");
      const market = this.#market(symbol);
      market.oracle = market.roundMark(price);
      this.#setMark(market, market.computeMark(this.#now, elsewhere));
    });
  }

  pushMark(symbol: string, mark: Fixed, oracle: Fixed = mark): void {
    this.#run(() => {
      if (this.#internal) bad("the exchange works out its own mark price");
      if (mark <= 0n || oracle <= 0n) bad("a mark price is above zero");
      const market = this.#market(symbol);
      market.oracle = market.roundMark(oracle);
      this.#setMark(market, market.roundMark(mark));
    });
  }

  // One settlement at a rate for the whole interval.
  pushFunding(symbol: string, rate: number, premium = 0): void {
    this.#run(() => {
      if (this.#internal) bad("the exchange works out its own funding");
      if (!(Math.abs(rate) <= FUNDING_CAP)) {
        bad(`a funding rate is at most ${FUNDING_CAP}`);
      }
      this.#clearing.fund(this.#market(symbol), rate, premium);
    });
  }

  // Orders are refused, triggers and liquidations wait. Cancels go through.
  halt(symbol: string, reason: string): void {
    this.#run(() => {
      const market = this.#market(symbol);
      if (market.halted !== undefined) return;
      market.halted = reason;
      this.#emit({ type: "halt", symbol, reason });
    });
  }

  // What waited runs at the next mark price, not at the old one.
  resume(symbol: string): void {
    this.#run(() => {
      const market = this.#market(symbol);
      if (market.halted === undefined) return;
      market.halted = undefined;
      this.#emit({ type: "resume", symbol });
    });
  }

  haltReason(symbol: string): string | undefined {
    return this.#market(symbol).halted;
  }

  // From now on. Events arrive after the command that caused them, in order,
  // and a listener may send commands of its own.
  onEvent(listener: (event: ExchangeEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  get instruments(): readonly Instrument[] {
    return this.#markets.map((market) => market.instrument);
  }

  book(symbol: string, depth = DEFAULT_BOOK_DEPTH): BookSnapshot {
    this.advance();
    const { book } = this.#market(symbol);
    const levels = Math.min(depth, MAX_BOOK_DEPTH);
    return {
      t: this.#now,
      symbol,
      bids: book.levels("buy", levels),
      asks: book.levels("sell", levels),
    };
  }

  markPrice(symbol: string): Fixed | undefined {
    this.advance();
    return this.#market(symbol).mark;
  }

  order(id: string, clientId: string): OrderState | undefined {
    this.advance();
    return this.#trader(id).orders.get(clientId)?.state();
  }

  openOrders(id: string, symbol?: string): readonly OrderState[] {
    this.advance();
    const result: OrderState[] = [];
    for (const order of this.#trader(id).open) {
      if (symbol === undefined || order.request.symbol === symbol) {
        result.push(order.state());
      }
    }
    return result;
  }

  // Notional this account has traded since it was opened.
  volume(id: string): Fixed {
    return this.#trader(id).volume.lifetime as Fixed;
  }

  account(id: string): AccountState {
    this.advance();
    return accountState(this.#trader(id), this.#markets, this.#now);
  }

  // The balance of the vault with its open positions at the mark price.
  // Below zero, the exchange owes money it does not have.
  get insuranceFund(): Fixed {
    return crossEquity(this.#vault.account, this.#markets);
  }

  get feesCollected(): Fixed {
    return this.#ledger.fees;
  }

  audit(): Audit {
    return this.#ledger.audit(this.#markets.map((market) => market.mark));
  }

  // All state that the event log carries, in one comparable value.
  snapshot(): ExchangeState {
    this.advance();
    const open = [];
    for (const trader of this.#traders.values()) {
      for (const order of trader.open) {
        open.push({
          account: trader.id,
          queue: order.queue,
          remaining: order.remaining,
          order: order.state(),
        });
      }
    }
    return stateOf(
      this.#ledger,
      this.#markets,
      open,
      [...this.#scheduled].map((trader) => ({
        account: trader.id,
        at: trader.cancelAt as number,
      })),
    );
  }

  #run<T>(command: () => T): T {
    const now = this.#clock.now();
    if (now >= this.#due) this.#catchUp(now);
    if (now > this.#now) this.#now = now;
    try {
      const result = command();
      this.#clearing.settle();
      return result;
    } finally {
      this.#flush();
    }
  }

  #catchUp(now: number): void {
    while (this.#due <= now) {
      const at = this.#due;
      this.#now = Math.max(this.#now, at);
      for (const trader of [...this.#scheduled]) {
        if ((trader.cancelAt as number) > at) continue;
        this.#scheduled.delete(trader);
        trader.cancelAt = undefined;
        const day = Math.floor(at / DAY_MS);
        trader.cancelsUsed =
          trader.cancelDay === day ? trader.cancelsUsed + 1 : 1;
        trader.cancelDay = day;
        this.#emit({ type: "schedule-cancel", account: trader.id });
        this.#cancelAll(trader, undefined, "scheduled");
      }
      if (this.#nextSample <= at) {
        this.#nextSample += PREMIUM_SAMPLE_MS;
        if (this.#internal) {
          for (const market of this.#markets) market.samplePremium();
        }
        this.#clearing.unwindVault();
      }
      for (const market of this.#markets) {
        if ((this.#nextFunding[market.index] as number) > at) continue;
        this.#nextFunding[market.index] =
          at + market.instrument.fundingIntervalMs;
        const premium = this.#internal ? market.takePremium() : undefined;
        if (premium === undefined) continue;
        this.#clearing.fund(market, fundingRate(premium), premium);
      }
      if (this.#nextDay <= at) {
        this.#nextDay += DAY_MS;
        this.#endDay();
      }
      this.#clearing.settle();
      this.#plan();
    }
  }

  #plan(): void {
    let due = Math.min(this.#nextSample, this.#nextDay);
    for (const at of this.#nextFunding) due = Math.min(due, at);
    for (const trader of this.#scheduled) {
      due = Math.min(due, trader.cancelAt as number);
    }
    this.#due = due;
  }

  // Fees follow the volume of the last fourteen whole days.
  #endDay(): void {
    this.#volume.endDay();
    const everyone = this.#volume.window.maker;
    for (const trader of this.#traders.values()) {
      if (trader.kind !== "trader") continue;
      trader.volume.endDay();
      const { maker, total } = trader.volume.window;
      const share = everyone === 0n ? 0 : Number(maker) / Number(everyone);
      const rates = feeRates(this.#fees, total, share);
      trader.takerRate = rates.taker;
      trader.makerRate = rates.maker;
    }
  }

  #emit(body: ExchangeEventBody): void {
    this.#seq += 1;
    if (this.#listeners.size === 0) return;
    this.#pending.push({ ...body, seq: this.#seq, t: this.#now });
  }

  // A listener that sends a command adds to the queue that is being emptied,
  // so everyone sees one order of events.
  #flush(): void {
    if (this.#flushing || this.#pending.length === 0) return;
    this.#flushing = true;
    // A listener that throws does not cost the others an event. The command
    // it was told about has happened, so its error comes last.
    let failure: { readonly error: unknown } | undefined;
    while (this.#pending.length > 0) {
      const events = this.#pending;
      this.#pending = [];
      for (const event of events) {
        for (const listener of this.#listeners) {
          try {
            listener(event);
          } catch (error) {
            failure ??= { error };
          }
        }
      }
    }
    this.#flushing = false;
    if (failure) throw failure.error;
  }

  #setMark(market: Market<Order>, mark: Fixed): void {
    market.setMark(mark);
    invariant(market.oracle !== undefined, "a mark without an oracle price");
    this.#emit({
      type: "mark",
      symbol: market.symbol,
      mark,
      oracle: market.oracle,
    });
    for (const trader of this.#holders[market.index] ?? []) {
      if (trader.kind !== "street") this.#touched.add(trader);
    }
    // An account that is short loses its position before its stop at the
    // same mark price can trade.
    this.#clearing.settle();
    this.#desk.fireTriggers(market);
  }

  #open(id: string, kind: AccountKind): Trader {
    const trader = new Trader(
      id,
      kind,
      this.#ledger,
      this.#markets.length,
      this.#fees,
    );
    this.#traders.set(id, trader);
    this.#emit({ type: "open-account", account: id, kind });
    return trader;
  }

  #deposit(trader: Trader, amount: Fixed): void {
    if (amount === 0n) return;
    this.#ledger.deposit(trader.account, amount);
    this.#emit({ type: "deposit", account: trader.id, amount });
  }

  #moveMargin(trader: Trader, market: Market<Order>, amount: Fixed): void {
    this.#ledger.moveMargin(trader.account, market.index, amount);
    this.#emit({
      type: "margin",
      account: trader.id,
      symbol: market.symbol,
      amount,
    });
  }

  #reportSlot(trader: Trader, market: Market<Order>): void {
    const { leverage, isolated } = slotOf(trader.account, market.index);
    this.#emit({
      type: "leverage",
      account: trader.id,
      symbol: market.symbol,
      leverage,
      isolated,
    });
  }

  #cancelAll(
    trader: Trader,
    symbol: string | undefined,
    reason: "user" | "scheduled",
  ): number {
    let count = 0;
    for (const order of [...trader.open]) {
      if (symbol !== undefined && order.request.symbol !== symbol) continue;
      this.#desk.cancel(order, reason);
      count += 1;
    }
    return count;
  }

  #trader(id: string): Trader {
    const trader = this.#traders.get(id);
    if (!trader) throw new GauntletError("not-found", `no account ${id}`);
    return trader;
  }

  #market(symbol: string): Market<Order> {
    const market = this.#markets.find((item) => item.symbol === symbol);
    if (!market) throw new GauntletError("not-found", `no market ${symbol}`);
    return market;
  }

  #order(id: string, clientId: string): Order {
    const order = this.#trader(id).orders.get(clientId);
    if (!order) throw new GauntletError("not-found", `no order ${clientId}`);
    return order;
  }
}

// The first multiple of step after now.
function nextAfter(now: number, step: number): number {
  return (Math.floor(now / step) + 1) * step;
}

function bad(message: string): never {
  throw new GauntletError("invalid-argument", message);
}
