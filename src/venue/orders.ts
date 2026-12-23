import { GauntletError, invariant } from "../base/errors.ts";
import { abs, type Fixed, min, neg, ZERO } from "../base/fixed.ts";
import type { Side } from "../market/types.ts";
import {
  canCarry,
  canFill,
  checkRequest,
  isPriceOf,
  outOfBand,
  RESERVED_PREFIX,
  rejection,
  sameRequest,
  wouldTake,
} from "./admission.ts";
import { crosses, opposite } from "./book.ts";
import type { ExchangeEventBody, TradeKind, TradeSide } from "./events.ts";
import { type Ledger, notionalOf, slotOf } from "./ledger.ts";
import type { Market } from "./market.ts";
import { isPrice, isSize } from "./rules.ts";
import {
  type CancelReason,
  type OpenOrders,
  Order,
  type Trader,
} from "./trader.ts";
import { isTriggered, TriggerList } from "./triggers.ts";
import type { OrderRequest, RejectReason } from "./types.ts";

// What the parts of the exchange share. The exchange owns it.
export type Floor = {
  readonly ledger: Ledger;
  readonly markets: readonly Market<Order>[];
  readonly priceBand: number;
  // Traders with a position, per market.
  readonly holders: readonly Set<Trader>[];
  // Traders whose collateral changed since it was last checked.
  readonly touched: Set<Trader>;
  // Notional traded by everyone, per maker side.
  onVolume(value: Fixed): void;
  now(): number;
  emit(event: ExchangeEventBody): void;
};

export type Party = {
  readonly trader: Trader;
  readonly order?: Order;
  readonly liquidation?: boolean;
};

export type OrderChange = {
  readonly price?: Fixed;
  // The whole size, with what is already filled.
  readonly size?: Fixed;
  readonly triggerPrice?: Fixed;
};

// The life of an order from the request to its last state, and every trade.
export class OrderDesk {
  readonly #floor: Floor;
  readonly #triggers: readonly TriggerList[];
  #orders = 0;
  #queue = 0;
  #trades = 0;

  constructor(floor: Floor) {
    this.#floor = floor;
    this.#triggers = floor.markets.map(() => new TriggerList());
  }

  submit(trader: Trader, input: OrderRequest): Order {
    checkRequest(input);
    const before = trader.orders.get(input.clientId);
    if (before) {
      if (sameRequest(before.request, input)) return before;
      throw new GauntletError(
        "conflict",
        `client id ${input.clientId} names a different order`,
      );
    }
    const { markets, priceBand } = this.#floor;
    const market = markets.find((item) => item.symbol === input.symbol);
    const request: OrderRequest = input.trigger
      ? { ...input, trigger: { ...input.trigger } }
      : { ...input };
    // An order for a market that does not exist still needs one to hang on.
    const order = this.#create(trader, market ?? firstOf(markets), request);
    const reject = market
      ? rejection(trader, market, request, markets, priceBand)
      : "unknown-symbol";
    if (reject) {
      order.status = "rejected";
      order.reject = reject;
      order.remaining = ZERO;
      trader.finish(order);
      this.#report(order);
      return order;
    }
    if (request.trigger) {
      order.status = "pending-trigger";
      this.#triggers[order.market.index]?.add(order);
      if (request.reduceOnly) openOf(order).reducing.add(order);
      this.#report(order);
      return order;
    }
    this.#execute(order);
    return order;
  }

  // An order the exchange itself sends: a liquidation, or the vault getting
  // out of a position. It skips admission and never rests.
  sendInternal(
    trader: Trader,
    market: Market<Order>,
    side: Side,
    size: Fixed,
    price: Fixed,
    label: "liquidation" | "unwind",
  ): Order {
    const request: OrderRequest = {
      clientId: `${RESERVED_PREFIX}${label}:${this.#orders + 1}`,
      symbol: market.symbol,
      side,
      size,
      price,
      tif: "ioc",
      reduceOnly: true,
    };
    const order = this.#create(
      trader,
      market,
      request,
      label === "liquidation",
    );
    this.#execute(order);
    return order;
  }

  cancel(order: Order, reason: CancelReason): void {
    if (order.status === "pending-trigger") {
      this.#triggers[order.market.index]?.remove(order);
    } else if (order.level) {
      this.#hold(order, -order.remaining as Fixed);
      order.market.book.remove(order);
    }
    this.#finish(order, reason);
  }

  // A smaller size at the same price keeps its place in the queue. Any other
  // change is a new order in the old one's name: it goes to the back and may
  // trade at once. Nothing happens to the order when the change is refused.
  modify(order: Order, change: OrderChange): RejectReason | undefined {
    const { trader, market } = order;
    const { instrument } = market;
    const old = order.request;
    const price = change.price ?? old.price;
    const size = change.size ?? old.size;
    const trigger =
      old.trigger && change.triggerPrice !== undefined
        ? { ...old.trigger, price: change.triggerPrice }
        : old.trigger;
    if (change.triggerPrice !== undefined && !old.trigger) return "bad-price";
    if (!isPriceOf(trader, instrument, price)) return "bad-price";
    if (trigger && !isPrice(instrument, trigger.price)) return "bad-price";
    if (!isSize(instrument, size) || size <= order.filled) return "bad-size";
    // Clipped size is gone. What is left is counted from what still works.
    const remaining = (order.remaining + size - old.size) as Fixed;
    if (remaining <= 0n) return "bad-size";
    const request: OrderRequest = {
      ...old,
      price,
      size,
      ...(trigger ? { trigger } : {}),
    };
    if (order.status === "pending-trigger") {
      const mark = market.mark;
      if (mark === undefined) return "halted";
      if (trigger && isTriggered(order.side, trigger, mark)) return "bad-price";
      const waiting = this.#triggers[market.index] as TriggerList;
      waiting.remove(order);
      this.#rewrite(order, request, remaining);
      waiting.add(order);
      this.#report(order);
      return undefined;
    }
    if (price === old.price && size <= old.size) {
      const by = (order.remaining - remaining) as Fixed;
      if (by === 0n) return undefined;
      market.book.reduce(order, by);
      this.#hold(order, neg(by));
      this.#rewrite(order, request, remaining);
      this.#report(order);
      return undefined;
    }
    if (trader.kind !== "street") {
      if (market.halted !== undefined) return "halted";
      const refusal = this.#refuseMove(order, request, remaining);
      if (refusal) return refusal;
    }
    this.#hold(order, neg(order.remaining));
    market.book.remove(order);
    openOf(order).reducing.delete(order);
    this.#rewrite(order, request, remaining);
    this.#execute(order);
    return undefined;
  }

  // To the back of the queue at its own price.
  requeue(order: Order): void {
    if (!order.level) return;
    order.market.book.remove(order);
    order.market.book.add(order);
    this.#queue += 1;
    order.queue = this.#queue;
    this.#report(order);
  }

  // After the mark price moved.
  fireTriggers(market: Market<Order>): void {
    if (market.halted !== undefined || market.mark === undefined) return;
    const waiting = this.#triggers[market.index] as TriggerList;
    for (;;) {
      const order = waiting.take(market.mark);
      if (!order) return;
      const { trader, request } = order;
      order.status = "open";
      openOf(order).reducing.delete(order);
      if (wouldTake(market, request)) {
        this.#finish(order, "would-take");
      } else if (
        !request.reduceOnly &&
        !canCarry(trader, market, request, order.remaining, this.#floor.markets)
      ) {
        this.#finish(order, "margin");
      } else {
        this.#execute(order);
      }
    }
  }

  // Moves size between two accounts. The book, the vault, and
  // auto-deleveraging all come through here.
  trade(
    kind: TradeKind,
    market: Market<Order>,
    buyer: Party,
    seller: Party,
    taker: Side,
    price: Fixed,
    size: Fixed,
  ): void {
    const value = notionalOf(size, price);
    const buy = this.#settle(kind, market, buyer, size, price, value, {
      maker: taker === "sell",
    });
    const sell = this.#settle(kind, market, seller, neg(size), price, value, {
      maker: taker === "buy",
    });
    if (kind === "book") {
      market.last = price;
      this.#floor.onVolume(value);
    }
    this.#trades += 1;
    this.#floor.emit({
      type: "trade",
      id: String(this.#trades),
      symbol: market.symbol,
      kind,
      taker,
      price,
      size,
      buyer: buy,
      seller: sell,
    });
  }

  // Reduce-only orders follow the position. One larger than the position is
  // cut to it, and one that no longer reduces anything is cancelled.
  followPosition(trader: Trader, market: Market<Order>): void {
    const { size } = slotOf(trader.account, market.index);
    const { reducing } = trader.byMarket[market.index] as OpenOrders;
    if (reducing.size === 0) return;
    const most = abs(size);
    for (const order of [...reducing]) {
      if (size === 0n || size > 0n === (order.side === "buy")) {
        this.cancel(order, "reduce-only");
      } else if (order.level && order.remaining > most) {
        market.book.reduce(order, (order.remaining - most) as Fixed);
        this.#touch(order);
        this.#report(order);
      }
    }
  }

  #create(
    trader: Trader,
    market: Market<Order>,
    request: OrderRequest,
    liquidation = false,
  ): Order {
    this.#orders += 1;
    const order = new Order(
      this.#orders,
      trader,
      market,
      request,
      this.#floor.now(),
      liquidation,
    );
    trader.orders.set(request.clientId, order);
    trader.open.add(order);
    return order;
  }

  #refuseMove(
    order: Order,
    request: OrderRequest,
    remaining: Fixed,
  ): RejectReason | undefined {
    const { trader, market } = order;
    const { markets } = this.#floor;
    if (
      !request.reduceOnly &&
      notionalOf(request.size, request.price) < market.instrument.minNotional
    ) {
      return "min-notional";
    }
    if (outOfBand(market, request.price, this.#floor.priceBand)) {
      return "price-band";
    }
    if (wouldTake(market, request)) return "would-take";
    if (request.reduceOnly) return undefined;
    this.#hold(order, neg(order.remaining));
    const carried = canCarry(trader, market, request, remaining, markets);
    this.#hold(order, order.remaining);
    return carried ? undefined : "insufficient-margin";
  }

  #rewrite(order: Order, request: OrderRequest, remaining: Fixed): void {
    order.request = request;
    order.price = request.price;
    order.remaining = remaining;
    this.#touch(order);
  }

  // An incoming order: trade what crosses, then rest or go away.
  #execute(order: Order): void {
    const { trader, market, request } = order;
    this.#queue += 1;
    order.queue = this.#queue;
    if (request.reduceOnly) {
      const { size } = slotOf(trader.account, market.index);
      const reduces = size !== 0n && size > 0n !== (order.side === "buy");
      order.remaining = reduces ? min(order.remaining, abs(size)) : ZERO;
      if (order.remaining === 0n) {
        this.#finish(order, "reduce-only");
        return;
      }
    }
    const best = market.book.best(opposite(order.side));
    if (best !== undefined && crosses(order.side, order.price, best)) {
      this.#touch(order);
      this.#report(order);
      if (!this.#match(order)) return;
    }
    if (order.remaining === 0n) {
      this.#finish(order, spent(order));
    } else if (request.tif === "ioc") {
      this.#finish(order, "ioc");
    } else {
      market.book.add(order);
      this.#hold(order, order.remaining);
      if (request.reduceOnly) openOf(order).reducing.add(order);
      this.#touch(order);
      this.#report(order);
    }
  }

  // False when the order was cancelled on the way.
  #match(taker: Order): boolean {
    const { market } = taker;
    const { book } = market;
    const { markets } = this.#floor;
    const other = opposite(taker.side);
    while (taker.remaining > 0n) {
      const maker = book.first(other);
      if (!maker || !crosses(taker.side, taker.price, maker.price)) break;
      const size = min(taker.remaining, maker.remaining);
      if (maker.trader === taker.trader) {
        this.#meetSelf(taker, maker, size);
        continue;
      }
      const { price } = maker;
      const value = notionalOf(size, price);
      const delta = taker.side === "buy" ? size : neg(size);
      const makerFee = maker.trader.fee(value, true);
      if (
        !canFill(maker.trader, market, neg(delta), price, makerFee, markets)
      ) {
        this.cancel(maker, "margin");
        continue;
      }
      const takerFee = taker.trader.fee(value, false);
      if (!canFill(taker.trader, market, delta, price, takerFee, markets)) {
        this.#finish(taker, "margin");
        return false;
      }
      this.#hold(maker, neg(size));
      book.reduce(maker, size);
      taker.remaining = (taker.remaining - size) as Fixed;
      const [buyer, seller] =
        taker.side === "buy" ? [taker, maker] : [maker, taker];
      this.trade(
        "book",
        market,
        partyOf(buyer),
        partyOf(seller),
        taker.side,
        price,
        size,
      );
      if (maker.remaining === 0n) {
        this.#finish(maker, spent(maker));
      } else {
        this.#touch(maker);
        this.#report(maker);
      }
      this.followPosition(maker.trader, market);
      this.followPosition(taker.trader, market);
    }
    return true;
  }

  // The resting order gives way. For the street both sizes shrink instead: a
  // recorded trade that hits recorded orders is one that already happened.
  #meetSelf(taker: Order, maker: Order, size: Fixed): void {
    if (maker.trader.kind !== "street") {
      this.cancel(maker, "self-trade");
      return;
    }
    taker.remaining = (taker.remaining - size) as Fixed;
    this.#hold(maker, neg(size));
    maker.market.book.reduce(maker, size);
    if (maker.remaining === 0n) {
      this.#finish(maker, "self-trade");
    } else {
      this.#touch(maker);
      this.#report(maker);
    }
  }

  #settle(
    kind: TradeKind,
    market: Market<Order>,
    party: Party,
    delta: Fixed,
    price: Fixed,
    value: Fixed,
    role: { readonly maker: boolean },
  ): TradeSide {
    const { trader, order } = party;
    const { ledger, holders, touched } = this.#floor;
    const fee = kind === "book" ? trader.fee(value, role.maker) : ZERO;
    const realized = ledger.fill(
      trader.account,
      market.index,
      delta,
      price,
      fee,
    );
    if (kind === "book") trader.volume.add(value, role.maker);
    if (order) {
      const size = abs(delta);
      order.filled = (order.filled + size) as Fixed;
      order.quote += size * price;
    }
    if (slotOf(trader.account, market.index).size === 0n) {
      holders[market.index]?.delete(trader);
    } else {
      holders[market.index]?.add(trader);
    }
    if (trader.kind !== "street") touched.add(trader);
    return {
      account: trader.id,
      orderId: order ? String(order.id) : kind,
      clientId: order?.request.clientId ?? kind,
      liquidity: role.maker ? "maker" : "taker",
      fee,
      realized,
      liquidation: party.liquidation ?? order?.liquidation ?? false,
    };
  }

  // Counts size that would add to a position when it trades.
  #hold(order: Order, by: Fixed): void {
    if (order.request.reduceOnly) return;
    const open = openOf(order);
    if (order.side === "buy") open.buy += by;
    else open.sell += by;
    invariant(open.buy >= 0n && open.sell >= 0n, "open size below zero");
  }

  // The last state of an order. The reason counts only when something was
  // left to cancel.
  #finish(order: Order, reason: CancelReason): void {
    if (order.filled === order.request.size) {
      order.status = "filled";
    } else {
      order.status = "cancelled";
      order.cancelReason = reason;
    }
    order.remaining = ZERO;
    openOf(order).reducing.delete(order);
    order.trader.finish(order);
    this.#touch(order);
    this.#report(order);
  }

  #touch(order: Order): void {
    order.updatedAt = this.#floor.now();
  }

  #report(order: Order): void {
    this.#floor.emit({
      type: "order",
      account: order.trader.id,
      queue: order.queue,
      remaining: order.remaining,
      order: order.state(),
    });
  }
}

function openOf(order: Order): OpenOrders {
  return order.trader.byMarket[order.market.index] as OpenOrders;
}

// Why an order with nothing left was not filled whole, if it was not.
function spent(order: Order): CancelReason {
  return order.request.reduceOnly ? "reduce-only" : "self-trade";
}

function partyOf(order: Order): Party {
  return { trader: order.trader, order };
}

function firstOf(markets: readonly Market<Order>[]): Market<Order> {
  const first = markets[0];
  invariant(first, "an exchange has a market");
  return first;
}
