import { abs, type Fixed, min, neg, toNumber, ZERO } from "../base/fixed.ts";
import type { Side } from "../market/types.ts";
import { crosses, opposite } from "./book.ts";
import type { LiquidationStage } from "./events.ts";
import {
  type FundingPayment,
  notionalOf,
  type Slot,
  slotOf,
  unrealized,
} from "./ledger.ts";
import {
  crossEquity,
  crossMaintenance,
  isolatedEquity,
  maintenanceMargin,
  markNotional,
  markOf,
} from "./margin.ts";
import type { Market } from "./market.ts";
import type { Floor, OrderDesk } from "./orders.ts";
import { finestTick, roundSize } from "./rules.ts";
import type { Order, Trader } from "./trader.ts";

// Above this only a fifth of a position goes to the book at first.
const PARTIAL_ABOVE = 100_000n * 100_000_000n;
const PARTIAL_DIVISOR = 5n;
const COOLDOWN_MS = 30_000;

// How the vault gets rid of what it took over: a fifth at a time, no
// further from the mark than one part in a hundred.
const UNWIND_DIVISOR = 5n;
const UNWIND_SLIP = 100n;

const RATE_ONE = 1e12;
// size and price are in units of 1e-8, the rate in units of 1e-12.
const PAYMENT_DIVISOR = 10n ** 20n;

// The collateral that stands behind one or more positions: the shared
// balance, or the margin of one isolated position.
type Scope = {
  readonly markets: readonly Market<Order>[];
  equity(): Fixed;
  maintenance(): Fixed;
};

// What happens when an account cannot carry its positions: first the book,
// then the vault, then the traders on the other side.
export class ClearingHouse {
  readonly #floor: Floor;
  readonly #desk: OrderDesk;
  readonly #vault: Trader;

  constructor(floor: Floor, desk: OrderDesk, vault: Trader) {
    this.#floor = floor;
    this.#desk = desk;
    this.#vault = vault;
  }

  // Runs until no account that was touched is short. A liquidation touches
  // the accounts it trades with, so one can lead to the next.
  settle(): void {
    const { touched } = this.#floor;
    for (;;) {
      const [trader] = touched;
      if (!trader) return;
      touched.delete(trader);
      this.#check(trader);
      // Its own liquidation is no reason to look again before the next mark.
      touched.delete(trader);
    }
  }

  // Longs pay shorts at a positive rate, on the notional at the oracle price.
  fund(market: Market<Order>, rate: number, premium: number): void {
    const oracle = market.oracle ?? market.mark;
    if (oracle === undefined) return;
    const units = BigInt(Math.round(rate * RATE_ONE));
    const payments: FundingPayment[] = [];
    for (const trader of this.#floor.holders[market.index] ?? []) {
      const { size } = slotOf(trader.account, market.index);
      const raw = size * oracle * units;
      // Up for the payer and down for the receiver: ceil on a signed number.
      const amount =
        raw / PAYMENT_DIVISOR + (raw % PAYMENT_DIVISOR > 0n ? 1n : 0n);
      if (amount === 0n) continue;
      payments.push({ account: trader.id, amount: amount as Fixed });
      if (trader.kind !== "street") this.#floor.touched.add(trader);
    }
    this.#floor.ledger.fund(market.index, payments, this.#vault.account);
    this.#floor.emit({
      type: "funding",
      symbol: market.symbol,
      rate: Number(units) / RATE_ONE,
      premium,
      oracle,
      payments,
    });
  }

  unwindVault(): void {
    for (const market of this.#floor.markets) {
      const slot = slotOf(this.#vault.account, market.index);
      if (slot.size === 0n || market.halted !== undefined) continue;
      const mark = markOf(market);
      const slip = mark / UNWIND_SLIP;
      const slice = part(market, slot.size, UNWIND_DIVISOR);
      const side = closingSide(slot);
      const edge = side === "sell" ? mark - slip : mark + slip;
      const limit = onGrid(market, edge as Fixed, side);
      const best = market.book.best(opposite(side));
      if (best === undefined || !crosses(side, limit, best)) continue;
      this.#desk.sendInternal(
        this.#vault,
        market,
        side,
        slice,
        limit,
        "unwind",
      );
    }
  }

  #check(trader: Trader): void {
    const { account } = trader;
    const { markets } = this.#floor;
    const cross: Market<Order>[] = [];
    for (const market of markets) {
      const slot = slotOf(account, market.index);
      if (slot.size === 0n) continue;
      if (!slot.isolated) {
        cross.push(market);
        continue;
      }
      this.#checkScope(trader, {
        markets: [market],
        equity: () => (slot.size === 0n ? ZERO : isolatedEquity(slot, market)),
        maintenance: () =>
          slot.size === 0n
            ? ZERO
            : maintenanceMargin(market.tiers, markNotional(slot, market)),
      });
    }
    if (cross.length === 0) return;
    this.#checkScope(trader, {
      markets: cross,
      equity: () => crossEquity(account, markets),
      maintenance: () => crossMaintenance(account, markets),
    });
  }

  #checkScope(trader: Trader, scope: Scope): void {
    if (scope.markets.some((market) => market.halted !== undefined)) return;
    if (trader === this.#vault) {
      // Nobody stands behind the vault but the traders on the other side.
      if (scope.equity() < 0n) this.#deleverage(trader, scope);
      return;
    }
    if (scope.equity() >= scope.maintenance()) return;
    for (const order of [...trader.open]) {
      if (scope.markets.includes(order.market)) {
        this.#desk.cancel(order, "liquidated");
      }
    }
    if (twoThirds(scope)) {
      this.#sendToBook(trader, scope);
      if (twoThirds(scope)) return;
    }
    if (scope.equity() >= 0n && this.#vaultCanTake(trader, scope)) {
      this.#toVault(trader, scope);
    } else {
      this.#deleverage(trader, scope);
    }
  }

  #sendToBook(trader: Trader, scope: Scope): void {
    const now = this.#floor.now();
    const whole = now < trader.cooldownUntil;
    for (const market of byLoss(trader, scope.markets)) {
      if (scope.equity() >= scope.maintenance()) return;
      const slot = slotOf(trader.account, market.index);
      const partial = !whole && markNotional(slot, market) > PARTIAL_ABOVE;
      if (partial) trader.cooldownUntil = now + COOLDOWN_MS;
      const side = closingSide(slot);
      const order = this.#desk.sendInternal(
        trader,
        market,
        side,
        partial ? part(market, slot.size, PARTIAL_DIVISOR) : abs(slot.size),
        bankruptcyPrice(trader, slot, market, scope.equity()),
        "liquidation",
      );
      if (order.filled > 0n) {
        this.#report(
          trader,
          market,
          "book",
          order.filled,
          (order.quote / order.filled) as Fixed,
        );
      }
    }
  }

  // The vault does not take a position that would leave it short itself.
  #vaultCanTake(trader: Trader, scope: Scope): boolean {
    const { markets } = this.#floor;
    const vault = this.#vault.account;
    const equity = crossEquity(vault, markets) + scope.equity();
    let needed = 0n;
    for (const market of markets) {
      let { size } = slotOf(vault, market.index);
      if (scope.markets.includes(market)) {
        size = (size + slotOf(trader.account, market.index).size) as Fixed;
      }
      if (size === 0n) continue;
      const value = notionalOf(abs(size), markOf(market));
      needed += maintenanceMargin(market.tiers, value);
    }
    return equity >= needed;
  }

  #toVault(trader: Trader, scope: Scope): void {
    const left = scope.equity();
    for (const market of scope.markets) {
      const { size } = slotOf(trader.account, market.index);
      if (size === 0n) continue;
      const mark = markOf(market);
      this.#transfer("backstop", market, trader, this.#vault, size, mark);
      this.#report(trader, market, "backstop", abs(size), mark);
    }
    if (left > 0n) this.#sweep(trader, this.#vault, left, "backstop");
  }

  #deleverage(trader: Trader, scope: Scope): void {
    for (const market of byLoss(trader, scope.markets)) {
      if (scope.equity() >= scope.maintenance() && scope.equity() >= 0n) return;
      const price = market.previousMark ?? markOf(market);
      const slot = slotOf(trader.account, market.index);
      const whole = abs(slot.size);
      // What an isolated position leaves falls into the shared balance when
      // it closes, so it is measured before.
      const short = slot.isolated
        ? slot.margin + unrealized(slot, price)
        : undefined;
      for (const other of this.#queue(trader, market, slot.size > 0n)) {
        if (slot.size === 0n) break;
        const theirs = abs(slotOf(other.account, market.index).size);
        const size = min(theirs, abs(slot.size));
        const signed = slot.size > 0n ? size : neg(size);
        this.#transfer("adl", market, trader, other, signed, price);
        this.#report(other, market, "adl", size, price);
      }
      this.#report(trader, market, "adl", whole, price);
      if (short !== undefined && short < 0n && trader !== this.#vault) {
        this.#sweep(this.#vault, trader, neg(short as Fixed), "bad-debt");
      }
    }
    const { account } = trader;
    if (trader === this.#vault || account.slots.some(isOpenCross)) return;
    if (account.balance < 0n) {
      this.#sweep(this.#vault, trader, neg(account.balance), "bad-debt");
    }
  }

  // Who is closed first: profit and leverage put a trader at the front.
  // Traders without a profit come after all that have one, then the vault,
  // and the street last.
  #queue(from: Trader, market: Market<Order>, long: boolean): Trader[] {
    const { markets, holders } = this.#floor;
    const ranked: { trader: Trader; group: number; score: number }[] = [];
    for (const trader of holders[market.index] ?? []) {
      const slot = slotOf(trader.account, market.index);
      if (trader === from || slot.size > 0n === long) continue;
      const mark = toNumber(markOf(market));
      const entry = Number(slot.cost) / Number(slot.size);
      const equity = toNumber(
        slot.isolated
          ? isolatedEquity(slot, market)
          : crossEquity(trader.account, markets),
      );
      const leverage =
        toNumber(markNotional(slot, market)) / Math.max(equity, 1e-8);
      const gain = slot.size > 0n ? mark / entry : entry / mark;
      const group =
        trader.kind === "street" ? 3 : trader.kind === "vault" ? 2 : 0;
      ranked.push({
        trader,
        group: group + (group === 0 && gain <= 1 ? 1 : 0),
        score: gain * leverage,
      });
    }
    // holders keeps the order in which positions were opened, and the sort is
    // stable, so equal scores do not depend on anything but the run.
    ranked.sort((a, b) => a.group - b.group || b.score - a.score);
    return ranked.map((item) => item.trader);
  }

  // The position goes from one account to the other at a price, without a fee.
  #transfer(
    kind: "backstop" | "adl",
    market: Market<Order>,
    from: Trader,
    to: Trader,
    size: Fixed,
    price: Fixed,
  ): void {
    const giver = { trader: from, liquidation: true };
    const taker = { trader: to };
    if (size > 0n) {
      this.#desk.trade(kind, market, taker, giver, "sell", price, size);
    } else {
      this.#desk.trade(kind, market, giver, taker, "buy", price, neg(size));
    }
    this.#desk.followPosition(from, market);
    this.#desk.followPosition(to, market);
  }

  #sweep(
    from: Trader,
    to: Trader,
    amount: Fixed,
    reason: "backstop" | "bad-debt",
  ): void {
    this.#floor.ledger.move(from.account, to.account, amount);
    this.#floor.touched.add(this.#vault);
    this.#floor.emit({
      type: "sweep",
      from: from.id,
      to: to.id,
      amount,
      reason,
    });
  }

  #report(
    trader: Trader,
    market: Market<Order>,
    stage: LiquidationStage,
    size: Fixed,
    price: Fixed,
  ): void {
    this.#floor.emit({
      type: "liquidation",
      account: trader.id,
      symbol: market.symbol,
      stage,
      size,
      price,
    });
  }
}

function isOpenCross(slot: Slot): boolean {
  return slot.size !== 0n && !slot.isolated;
}

function twoThirds(scope: Scope): boolean {
  return 3n * scope.equity() >= 2n * scope.maintenance();
}

function closingSide(slot: Slot): Side {
  return slot.size > 0n ? "sell" : "buy";
}

// The position that lost most first.
function byLoss(
  trader: Trader,
  markets: readonly Market<Order>[],
): Market<Order>[] {
  return markets
    .map((market) => ({
      market,
      result: unrealized(slotOf(trader.account, market.index), markOf(market)),
    }))
    .sort((a, b) => (a.result < b.result ? -1 : a.result > b.result ? 1 : 0))
    .map((item) => item.market);
}

function part(market: Market<Order>, size: Fixed, divisor: bigint): Fixed {
  const slice = roundSize(market.instrument, (abs(size) / divisor) as Fixed);
  return slice === 0n ? abs(size) : slice;
}

// The price at which closing the whole position, fee included, uses up the
// collateral behind it. A liquidation does not trade beyond it: what the
// book cannot do at this price would be somebody else's loss.
function bankruptcyPrice(
  trader: Trader,
  slot: Slot,
  market: Market<Order>,
  equity: Fixed,
): Fixed {
  const size = abs(slot.size);
  const value = notionalOf(size, markOf(market));
  const one = 100_000_000n;
  const long = slot.size > 0n;
  const quote = long ? value - equity : value + equity;
  const base = size * (long ? one - trader.takerRate : one + trader.takerRate);
  const price = (quote * one * one) / base;
  return onGrid(market, (price > 0n ? price : 0n) as Fixed, closingSide(slot));
}

// To a multiple of the finest tick, on the side that is better for whoever
// closes.
function onGrid(market: Market<Order>, price: Fixed, side: Side): Fixed {
  const tick = finestTick(market.instrument);
  const below = price - (price % tick);
  const rounded = side === "sell" && below !== price ? below + tick : below;
  return (rounded > 0n ? rounded : tick) as Fixed;
}
