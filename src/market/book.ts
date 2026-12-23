import { GauntletError } from "../base/errors.ts";
import { type Fixed, toNumber, ZERO } from "../base/fixed.ts";
import type { BookLevel, BookSnapshot, Side } from "./types.ts";

// locked: the best bid is the best ask. crossed: it is above. Neither lasts on
// an exchange that matches, so either one means that the book here is wrong or
// half updated.
export type BookState = "empty" | "one-sided" | "open" | "locked" | "crossed";

export type Sweep = {
  // Less than what was asked for when the side runs out.
  readonly filled: Fixed;
  // In quote units, exact up to the last digit, rounded against the taker.
  readonly notional: Fixed;
  // Undefined when nothing was filled.
  readonly average: Fixed | undefined;
  // The price of the last level touched.
  readonly worst: Fixed | undefined;
  readonly levels: number;
};

const MAX_LEVELS = 10_000;
const UNIT = 100_000_000n;

// The worst level first and the best one last. Most updates are near the top,
// and at the end of an array they move little.
class Ladder {
  readonly prices: bigint[] = [];
  readonly sizes: bigint[] = [];
  // 1 when a higher price is better, -1 when a lower one is.
  readonly #direction: 1 | -1;

  constructor(direction: 1 | -1) {
    this.#direction = direction;
  }

  set(price: bigint, size: bigint): void {
    let low = 0;
    let high = this.prices.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      const at = this.prices[middle] as bigint;
      const before = this.#direction === 1 ? at < price : at > price;
      if (before) low = middle + 1;
      else high = middle;
    }
    const held = this.prices[low] === price;
    if (size === 0n) {
      if (!held) return;
      this.prices.splice(low, 1);
      this.sizes.splice(low, 1);
    } else if (held) {
      this.sizes[low] = size;
    } else {
      if (this.prices.length >= MAX_LEVELS) throw tooDeep();
      this.prices.splice(low, 0, price);
      this.sizes.splice(low, 0, size);
    }
  }

  load(levels: readonly BookLevel[]): void {
    this.prices.length = 0;
    this.sizes.length = 0;
    // From the worst up, so that each one goes on the end.
    for (let index = levels.length - 1; index >= 0; index -= 1) {
      const level = levels[index] as BookLevel;
      this.set(level.price, level.size);
    }
  }

  level(depth: number): BookLevel | undefined {
    const index = this.prices.length - 1 - depth;
    const price = this.prices[index];
    const size = this.sizes[index];
    if (price === undefined || size === undefined) return undefined;
    return { price: price as Fixed, size: size as Fixed };
  }
}

// One symbol's book, by price level. A buy level is a bid.
export class OrderBook {
  readonly symbol: string;
  readonly #bids = new Ladder(1);
  readonly #asks = new Ladder(-1);
  #t = Number.NEGATIVE_INFINITY;

  constructor(symbol: string) {
    this.symbol = symbol;
  }

  // The time of the last change, or -Infinity.
  get t(): number {
    return this.#t;
  }

  // Replaces the whole book. False when it is older than what is here, and
  // then nothing changes.
  applySnapshot(snapshot: BookSnapshot): boolean {
    if (snapshot.symbol !== this.symbol) {
      throw new GauntletError(
        "invalid-argument",
        `a book of ${snapshot.symbol} is not one of ${this.symbol}`,
      );
    }
    for (const level of [...snapshot.bids, ...snapshot.asks]) {
      if (level.price <= 0n || level.size < 0n) throw badLevel();
    }
    if (Math.max(snapshot.bids.length, snapshot.asks.length) > MAX_LEVELS) {
      throw tooDeep();
    }
    if (snapshot.t < this.#t) return false;
    this.#bids.load(snapshot.bids);
    this.#asks.load(snapshot.asks);
    this.#t = snapshot.t;
    return true;
  }

  // The size is the new total at the price, and zero removes the level. False
  // when the update is older than the book.
  update(side: Side, price: Fixed, size: Fixed, t: number): boolean {
    if (price <= 0n || size < 0n) throw badLevel();
    if (t < this.#t) return false;
    this.#side(side).set(price, size);
    this.#t = t;
    return true;
  }

  #side(side: Side): Ladder {
    return side === "buy" ? this.#bids : this.#asks;
  }

  best(side: Side): BookLevel | undefined {
    return this.#side(side).level(0);
  }

  depth(side: Side): number {
    return this.#side(side).prices.length;
  }

  state(): BookState {
    const bid = this.best("buy")?.price;
    const ask = this.best("sell")?.price;
    if (bid === undefined && ask === undefined) return "empty";
    if (bid === undefined || ask === undefined) return "one-sided";
    return bid < ask ? "open" : bid === ask ? "locked" : "crossed";
  }

  // Undefined unless the state is open, here and for the two below. A mid of a
  // crossed book is a number that nobody quoted.
  mid(): number | undefined {
    const top = this.#top();
    return top && (toNumber(top.bid.price) + toNumber(top.ask.price)) / 2;
  }

  spread(): Fixed | undefined {
    const top = this.#top();
    return top && ((top.ask.price - top.bid.price) as Fixed);
  }

  // The mid weighted by the size on the other side: a large bid pushes it
  // toward the ask.
  microprice(): number | undefined {
    const top = this.#top();
    if (top === undefined) return undefined;
    const bidSize = toNumber(top.bid.size);
    const askSize = toNumber(top.ask.size);
    const weighted =
      toNumber(top.bid.price) * askSize + toNumber(top.ask.price) * bidSize;
    return weighted / (bidSize + askSize);
  }

  #top(): { bid: BookLevel; ask: BookLevel } | undefined {
    const bid = this.best("buy");
    const ask = this.best("sell");
    if (!bid || !ask || bid.price >= ask.price) return undefined;
    return { bid, ask };
  }

  // From -1, all asks, to 1, all bids, over the best levels of each side.
  // Undefined when there is nothing on either.
  imbalance(levels = 1): number | undefined {
    const total = (ladder: Ladder): number => {
      let size = 0n;
      for (let depth = 0; depth < levels; depth += 1) {
        const level = ladder.level(depth);
        if (level === undefined) break;
        size += level.size;
      }
      return toNumber(size as Fixed);
    };
    const bids = total(this.#bids);
    const asks = total(this.#asks);
    return bids + asks === 0 ? undefined : (bids - asks) / (bids + asks);
  }

  // The size resting at `limit` or better.
  sizeWithin(side: Side, limit: Fixed): Fixed {
    const { prices, sizes } = this.#side(side);
    let total = 0n;
    for (let index = prices.length - 1; index >= 0; index -= 1) {
      const price = prices[index] as bigint;
      if (side === "buy" ? price < limit : price > limit) break;
      total += sizes[index] as bigint;
    }
    return total as Fixed;
  }

  // What a taker of `size` gets: a buy lifts the asks from the lowest up. With
  // a limit it stops there.
  sweep(taker: Side, size: Fixed, limit?: Fixed): Sweep {
    if (size <= 0n) {
      throw new GauntletError("invalid-argument", "a sweep needs a size");
    }
    const ladder = this.#side(taker === "buy" ? "sell" : "buy");
    let left: bigint = size;
    let cost = 0n;
    let levels = 0;
    let worst: Fixed | undefined;
    for (;;) {
      const level = left > 0n ? ladder.level(levels) : undefined;
      if (level === undefined) break;
      const beyond =
        limit !== undefined &&
        (taker === "buy" ? level.price > limit : level.price < limit);
      if (beyond) break;
      const taken = level.size < left ? level.size : left;
      cost += taken * level.price;
      left -= taken;
      worst = level.price;
      levels += 1;
    }
    const filled = (size - left) as Fixed;
    if (filled === ZERO) {
      return { filled, notional: ZERO, average: undefined, worst, levels };
    }
    // A buyer pays the odd fraction and a seller does not get it.
    const against = (units: bigint, by: bigint): Fixed =>
      (taker === "buy" ? (units + by - 1n) / by : units / by) as Fixed;
    return {
      filled,
      notional: against(cost, UNIT),
      average: against(cost, filled),
      worst,
      levels,
    };
  }

  snapshot(levels = MAX_LEVELS): BookSnapshot {
    const side = (ladder: Ladder): BookLevel[] => {
      const count = Math.min(levels, ladder.prices.length);
      return Array.from({ length: count }, (_, depth) => {
        return ladder.level(depth) as BookLevel;
      });
    };
    return {
      t: this.#t,
      symbol: this.symbol,
      bids: side(this.#bids),
      asks: side(this.#asks),
    };
  }
}

function badLevel(): GauntletError {
  return new GauntletError(
    "invalid-argument",
    "a level needs a positive price and a size of zero or more",
  );
}

function tooDeep(): GauntletError {
  return new GauntletError(
    "limit-exceeded",
    `a book side has more than ${MAX_LEVELS} levels`,
  );
}
