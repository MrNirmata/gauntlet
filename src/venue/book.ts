import { invariant } from "../base/errors.ts";
import type { Fixed } from "../base/fixed.ts";
import type { BookLevel, Side } from "../market/types.ts";

// An order carries its own links. Cancel is then two pointer writes, with no
// search through the queue it stands in.
export class RestingOrder {
  readonly side: Side;
  price: Fixed;
  remaining: Fixed;
  level: Level | undefined;
  previous: RestingOrder | undefined;
  next: RestingOrder | undefined;

  constructor(side: Side, price: Fixed, remaining: Fixed) {
    this.side = side;
    this.price = price;
    this.remaining = remaining;
  }
}

type Level = {
  readonly price: Fixed;
  size: bigint;
  head: RestingOrder | undefined;
  tail: RestingOrder | undefined;
};

export function opposite(side: Side): Side {
  return side === "buy" ? "sell" : "buy";
}

// Whether an incoming order at limit trades with a resting one at price.
export function crosses(side: Side, limit: Fixed, price: Fixed): boolean {
  return side === "buy" ? price <= limit : price >= limit;
}

// Price-time priority. Each side is an array of levels with the best one
// last: most orders arrive near the best price, so most inserts move few
// elements, and taking the best level out is a pop.
export class OrderBook<T extends RestingOrder> {
  readonly #bids: Level[] = [];
  readonly #asks: Level[] = [];

  add(order: T): void {
    invariant(order.level === undefined, "the order is already in the book");
    const level = this.#levelAt(order.side, order.price);
    order.level = level;
    order.previous = level.tail;
    order.next = undefined;
    if (level.tail) level.tail.next = order;
    else level.head = order;
    level.tail = order;
    level.size += order.remaining;
  }

  remove(order: T): void {
    const level = order.level;
    invariant(level, "the order is not in the book");
    level.size -= order.remaining;
    if (order.previous) order.previous.next = order.next;
    else level.head = order.next;
    if (order.next) order.next.previous = order.previous;
    else level.tail = order.previous;
    order.level = undefined;
    order.previous = undefined;
    order.next = undefined;
    if (level.head === undefined) this.#drop(order.side, level);
  }

  // Takes size off an order that keeps its place.
  reduce(order: T, by: Fixed): void {
    const level = order.level;
    invariant(level, "the order is not in the book");
    invariant(by > 0n && by <= order.remaining, "reduce out of range");
    if (by === order.remaining) {
      this.remove(order);
      order.remaining = 0n as Fixed;
      return;
    }
    order.remaining = (order.remaining - by) as Fixed;
    level.size -= by;
  }

  // The order that trades next.
  first(side: Side): T | undefined {
    return (side === "buy" ? this.#bids : this.#asks).at(-1)?.head as
      | T
      | undefined;
  }

  best(side: Side): Fixed | undefined {
    return (side === "buy" ? this.#bids : this.#asks).at(-1)?.price;
  }

  levels(side: Side, depth: number): BookLevel[] {
    const from = side === "buy" ? this.#bids : this.#asks;
    const result: BookLevel[] = [];
    for (
      let index = from.length - 1;
      index >= 0 && result.length < depth;
      index -= 1
    ) {
      const level = from[index] as Level;
      result.push({ price: level.price, size: level.size as Fixed });
    }
    return result;
  }

  // In the order they would trade.
  *orders(side: Side): Generator<T> {
    const from = side === "buy" ? this.#bids : this.#asks;
    for (let index = from.length - 1; index >= 0; index -= 1) {
      let order = from[index]?.head;
      while (order) {
        yield order as T;
        order = order.next;
      }
    }
  }

  // The average price of selling (or buying) this much quote currency into
  // the side. Undefined when the side is empty. A side with less depth than
  // that gives the average over what it has.
  impactPrice(side: Side, notional: Fixed): number | undefined {
    const from = side === "buy" ? this.#bids : this.#asks;
    let quote = 0;
    let base = 0;
    const target = Number(notional);
    for (let index = from.length - 1; index >= 0 && quote < target; index--) {
      const level = from[index] as Level;
      const price = Number(level.price) / 1e8;
      const value = Math.min(target - quote, Number(level.size) * price);
      quote += value;
      base += value / price;
    }
    return base === 0 ? undefined : quote / base;
  }

  #levelAt(side: Side, price: Fixed): Level {
    const levels = side === "buy" ? this.#bids : this.#asks;
    const index = search(levels, side, price);
    const found = levels[index];
    if (found?.price === price) return found;
    const level: Level = {
      price,
      size: 0n,
      head: undefined,
      tail: undefined,
    };
    if (index === levels.length) levels.push(level);
    else levels.splice(index, 0, level);
    return level;
  }

  #drop(side: Side, level: Level): void {
    const levels = side === "buy" ? this.#bids : this.#asks;
    if (levels.at(-1) === level) {
      levels.pop();
      return;
    }
    levels.splice(search(levels, side, level.price), 1);
  }
}

// The first index whose level is not worse than price.
function search(levels: readonly Level[], side: Side, price: Fixed): number {
  let low = 0;
  let high = levels.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const at = (levels[middle] as Level).price;
    if (side === "buy" ? at < price : at > price) low = middle + 1;
    else high = middle;
  }
  return low;
}
