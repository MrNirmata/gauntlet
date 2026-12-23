import { GauntletError } from "../base/errors.ts";
import { abs, type Fixed, max, mul, toNumber } from "../base/fixed.ts";
import type { Instrument } from "../market/types.ts";
import { opposite } from "./book.ts";
import { initialMargin, notionalOf, slotOf, split } from "./ledger.ts";
import {
  crossEquity,
  crossInitial,
  isolatedEquity,
  maintenanceMargin,
  markOf,
  maxLeverageAt,
} from "./margin.ts";
import type { Market } from "./market.ts";
import { finestTick, isPrice, isSize } from "./rules.ts";
import type { Order, Trader } from "./trader.ts";
import { isTriggered } from "./triggers.ts";
import type { OrderRequest, RejectReason } from "./types.ts";

type Markets = readonly Market<Order>[];

const BASE_OPEN_ORDERS = 1000;
const MAX_OPEN_ORDERS = 5000;
// One more open order for each five million traded.
const VOLUME_PER_ORDER = 5_000_000n * 100_000_000n;

const MAX_CLIENT_ID = 128;
// Ids of orders that the exchange makes itself.
export const RESERVED_PREFIX = "exchange:";

// A request that is not an order at all is an error of the caller. One that
// the exchange does not want is a rejected order.
export function checkRequest(request: OrderRequest): void {
  const bad = (reason: string): never => {
    throw new GauntletError("invalid-argument", reason);
  };
  const { clientId, side, tif, trigger } = request;
  if (typeof clientId !== "string" || clientId.length === 0) {
    bad("an order needs a client id");
  }
  if (clientId.length > MAX_CLIENT_ID) {
    bad(`a client id has at most ${MAX_CLIENT_ID} characters`);
  }
  if (clientId.startsWith(RESERVED_PREFIX)) {
    bad(`a client id does not start with ${RESERVED_PREFIX}`);
  }
  if (side !== "buy" && side !== "sell") bad("side is buy or sell");
  if (tif !== "gtc" && tif !== "ioc" && tif !== "post-only") {
    bad("tif is gtc, ioc or post-only");
  }
  if (typeof request.size !== "bigint" || typeof request.price !== "bigint") {
    bad("size and price are Fixed");
  }
  if (typeof request.reduceOnly !== "boolean") bad("reduceOnly is a boolean");
  if (
    trigger !== undefined &&
    (typeof trigger.price !== "bigint" ||
      (trigger.kind !== "stop" && trigger.kind !== "take-profit"))
  ) {
    bad("a trigger has a price and is a stop or a take-profit");
  }
}

export function sameRequest(a: OrderRequest, b: OrderRequest): boolean {
  return (
    a.symbol === b.symbol &&
    a.side === b.side &&
    a.size === b.size &&
    a.price === b.price &&
    a.tif === b.tif &&
    a.reduceOnly === b.reduceOnly &&
    a.trigger?.price === b.trigger?.price &&
    a.trigger?.kind === b.trigger?.kind
  );
}

export function rejection(
  trader: Trader,
  market: Market<Order>,
  request: OrderRequest,
  markets: Markets,
  priceBand: number,
): RejectReason | undefined {
  const { instrument, mark } = market;
  const { price, size, side, trigger } = request;
  if (!isPriceOf(trader, instrument, price)) return "bad-price";
  if (trigger && !isPrice(instrument, trigger.price)) return "bad-price";
  if (!isSize(instrument, size)) return "bad-size";
  // The outside world does not ask.
  if (trader.kind === "street") return undefined;
  if (market.halted !== undefined || mark === undefined) return "halted";
  if (outOfBand(market, price, priceBand)) return "price-band";
  if (!request.reduceOnly && notionalOf(size, price) < instrument.minNotional) {
    return "min-notional";
  }
  if (!mayOpenAnother(trader, request)) return "too-many-orders";
  if (trigger && isTriggered(side, trigger, mark)) return "bad-price";
  const position = slotOf(trader.account, market.index).size;
  if (
    request.reduceOnly &&
    (position === 0n || position > 0n === (side === "buy"))
  ) {
    return "would-increase";
  }
  // The rest is asked again when the trigger fires.
  if (trigger) return undefined;
  if (wouldTake(market, request)) return "would-take";
  if (
    !request.reduceOnly &&
    !canCarry(trader, market, request, size, markets)
  ) {
    return "insufficient-margin";
  }
  return undefined;
}

// A recorded or made-up book may use prices between the ticks of an order.
export function isPriceOf(
  trader: Trader,
  instrument: Instrument,
  price: Fixed,
): boolean {
  return trader.kind === "street"
    ? price > 0n && price % finestTick(instrument) === 0n
    : isPrice(instrument, price);
}

// Further from the oracle than the band allows, as a fraction of it.
export function outOfBand(
  market: Market<Order>,
  price: Fixed,
  band: number,
): boolean {
  const reference = toNumber(market.oracle ?? markOf(market));
  return Math.abs(toNumber(price) - reference) > band * reference;
}

export function wouldTake(
  market: Market<Order>,
  request: OrderRequest,
): boolean {
  if (request.tif !== "post-only") return false;
  const best = market.book.best(opposite(request.side));
  if (best === undefined) return false;
  return request.side === "buy" ? request.price >= best : request.price <= best;
}

function mayOpenAnother(trader: Trader, request: OrderRequest): boolean {
  const open = trader.open.size;
  if (open < BASE_OPEN_ORDERS) return true;
  if (request.reduceOnly || request.trigger) return false;
  const earned = Number(trader.volume.lifetime / VOLUME_PER_ORDER);
  return open < Math.min(MAX_OPEN_ORDERS, BASE_OPEN_ORDERS + earned);
}

// The largest position the open orders can lead to, on either side.
function worstSize(position: bigint, buy: bigint, sell: bigint): Fixed {
  const long = position + buy;
  const short = sell - position;
  return max(long as Fixed, short as Fixed);
}

// What the position and the open orders of a market hold back from the
// shared collateral.
function held(
  trader: Trader,
  market: Market<Order>,
  buy: bigint,
  sell: bigint,
): Fixed {
  const slot = slotOf(trader.account, market.index);
  const worst = worstSize(slot.size, buy, sell);
  const counted = slot.isolated ? worst - abs(slot.size) : worst;
  if (counted <= 0n) return 0n as Fixed;
  return initialMargin(
    notionalOf(counted as Fixed, markOf(market)),
    slot.leverage,
  );
}

// Collateral that nothing holds back. Negative when the market moved against
// what is open.
export function freeMargin(trader: Trader, markets: Markets): Fixed {
  let free: bigint = crossEquity(trader.account, markets);
  for (const market of markets) {
    const { buy, sell } = trader.byMarket[
      market.index
    ] as Trader["byMarket"][0];
    const slot = slotOf(trader.account, market.index);
    if (slot.size === 0n && buy === 0n && sell === 0n) continue;
    free -= held(trader, market, buy, sell);
  }
  return free as Fixed;
}

// Whether the account can hold what the order may lead to, at the mark
// price. The price it really trades at is checked at each fill.
export function canCarry(
  trader: Trader,
  market: Market<Order>,
  request: OrderRequest,
  size: Fixed,
  markets: Markets,
): boolean {
  if (trader.kind !== "trader") return true;
  const { buy, sell } = trader.byMarket[market.index] as Trader["byMarket"][0];
  const slot = slotOf(trader.account, market.index);
  const nextBuy = request.side === "buy" ? buy + size : buy;
  const nextSell = request.side === "sell" ? sell + size : sell;
  const before = worstSize(slot.size, buy, sell);
  const after = worstSize(slot.size, nextBuy, nextSell);
  if (after <= before) return true;
  const value = notionalOf(after, markOf(market));
  if (slot.leverage > maxLeverageAt(market.tiers, value)) return false;
  const added =
    held(trader, market, nextBuy, nextSell) - held(trader, market, buy, sell);
  const fee =
    request.tif === "post-only"
      ? 0n
      : mul(notionalOf(size, markOf(market)), trader.takerRate, "ceil");
  return freeMargin(trader, markets) - added - fee >= 0n;
}

// Whether the account may trade delta at price now. A trade that adds to the
// position needs its initial margin. One that only closes must not leave less
// than nothing: a position sold to an accomplice far below the mark is a loss
// that somebody else would pay.
export function canFill(
  trader: Trader,
  market: Market<Order>,
  delta: Fixed,
  price: Fixed,
  fee: Fixed,
  markets: Markets,
): boolean {
  if (trader.kind !== "trader") return true;
  const { account } = trader;
  const slot = slotOf(account, market.index);
  const mark = markOf(market);
  const { closing, opening } = split(slot.size, delta);
  if (!slot.isolated) {
    const result = notionalOf(delta, mark) - notionalOf(delta, price) - fee;
    const equity = crossEquity(account, markets) + result;
    if (opening === 0n) return equity >= 0n;
    const after = abs((slot.size + delta) as Fixed);
    const needed =
      crossInitial(account, markets, market.index) +
      initialMargin(notionalOf(after, mark), slot.leverage);
    return equity >= needed;
  }
  let shared = crossEquity(account, markets) - crossInitial(account, markets);
  let own: bigint = isolatedEquity(slot, market);
  let size: bigint = slot.size;
  if (closing !== 0n) {
    own += notionalOf(closing, mark) - notionalOf(closing, price) - fee;
    if (own < 0n) return false;
    if (opening === 0n) return true;
    shared += own;
    own = 0n;
    size = 0n;
  } else {
    shared -= fee;
  }
  const value = notionalOf(opening, price);
  const margin = initialMargin(value, slot.leverage);
  own += margin + notionalOf(opening, mark) - value;
  const after = notionalOf(abs((size + opening) as Fixed), mark);
  return shared >= margin && own >= maintenanceMargin(market.tiers, after);
}
