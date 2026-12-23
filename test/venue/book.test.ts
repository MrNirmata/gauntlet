import { describe, expect, it } from "vitest";
import { type Fixed, fixed, min } from "../../src/base/fixed.ts";
import { Prng } from "../../src/base/prng.ts";
import type { Side } from "../../src/market/types.ts";
import { crosses, OrderBook, RestingOrder } from "../../src/venue/book.ts";
import { world } from "./world.ts";

// The same book as one unsorted list. Slow, and hard to get wrong.
type Plain = { id: number; side: Side; price: bigint; remaining: bigint };

class PlainBook {
  orders: Plain[] = [];

  first(side: Side): Plain | undefined {
    let best: Plain | undefined;
    for (const order of this.orders) {
      if (order.side !== side) continue;
      const better =
        best === undefined ||
        (side === "buy" ? order.price > best.price : order.price < best.price);
      if (better) best = order;
    }
    return best;
  }

  ranked(side: Side): Plain[] {
    return this.orders
      .filter((order) => order.side === side)
      .sort((a, b) =>
        a.price === b.price
          ? 0
          : (side === "buy" ? a.price > b.price : a.price < b.price)
            ? -1
            : 1,
      );
  }
}

class Tagged extends RestingOrder {
  readonly id: number;
  constructor(id: number, side: Side, price: Fixed, remaining: Fixed) {
    super(side, price, remaining);
    this.id = id;
  }
}

function view(orders: Iterable<Tagged | Plain>): string[] {
  return [...orders].map(
    (order) => `${order.id}:${order.price}:${order.remaining}`,
  );
}

describe("order book", () => {
  it("trades exactly as a list searched from end to end", () => {
    for (let seed = 1; seed <= 40; seed += 1) {
      const prng = new Prng(seed);
      const book = new OrderBook<Tagged>();
      const plain = new PlainBook();
      const live = new Map<number, Tagged>();
      for (let step = 0; step < 600; step += 1) {
        const context = `seed ${seed} step ${step}`;
        if (live.size > 0 && prng.chance(0.35)) {
          const order = prng.pick([...live.values()]);
          const twin = plain.orders.find((item) => item.id === order.id);
          if (prng.chance(0.4) && order.remaining > 1n) {
            const by = BigInt(1 + prng.int(Number(order.remaining) - 1));
            book.reduce(order, by as Fixed);
            if (twin) twin.remaining -= by;
          } else {
            book.remove(order);
            live.delete(order.id);
            plain.orders = plain.orders.filter((item) => item !== twin);
          }
        } else {
          const side: Side = prng.chance(0.5) ? "buy" : "sell";
          const price = BigInt(90 + prng.int(21)) as Fixed;
          const order = new Tagged(
            step,
            side,
            price,
            BigInt(1 + prng.int(9)) as Fixed,
          );
          let left: bigint = order.remaining;
          const other: Side = side === "buy" ? "sell" : "buy";
          const trades: string[] = [];
          const expected: string[] = [];
          while (order.remaining > 0n) {
            const maker = book.first(other);
            if (!maker || !crosses(side, price, maker.price)) break;
            const size = min(maker.remaining, order.remaining);
            trades.push(`${maker.id}:${size}`);
            order.remaining = (order.remaining - size) as Fixed;
            book.reduce(maker, size);
            if (maker.remaining === 0n) live.delete(maker.id);
          }
          while (left > 0n) {
            const maker = plain.first(other);
            if (!maker) break;
            if (side === "buy" ? maker.price > price : maker.price < price) {
              break;
            }
            const size = min(maker.remaining as Fixed, left as Fixed);
            expected.push(`${maker.id}:${size}`);
            left -= size;
            maker.remaining -= size;
            plain.orders = plain.orders.filter((item) => item.remaining > 0n);
          }
          expect(trades, context).toEqual(expected);
          if (left > 0n) {
            book.add(order);
            live.set(step, order);
            plain.orders.push({ id: step, side, price, remaining: left });
          }
        }
        for (const side of ["buy", "sell"] as const) {
          const ranked = plain.ranked(side);
          expect(view(book.orders(side)), context).toEqual(view(ranked));
          const sizes = new Map<bigint, bigint>();
          for (const { price, remaining } of ranked) {
            sizes.set(price, (sizes.get(price) ?? 0n) + remaining);
          }
          expect(
            book.levels(side, 100).map((level) => [level.price, level.size]),
            context,
          ).toEqual([...sizes]);
        }
      }
    }
  });

  it("averages the price of a notional over the levels it takes", () => {
    const book = new OrderBook<Tagged>();
    expect(book.impactPrice("sell", fixed(1000))).toBeUndefined();
    book.add(new Tagged(1, "sell", fixed(100), fixed(5)));
    book.add(new Tagged(2, "sell", fixed(125), fixed(100)));
    // 500 buys 5 at 100, the other 500 buys 4 at 125: 1000 / 9.
    expect(book.impactPrice("sell", fixed(1000))).toBeCloseTo(1000 / 9, 10);
    expect(book.impactPrice("sell", fixed(250))).toBe(100);
  });

  it("gives the exchange the trades of the list, with ioc, post-only and self-trades", () => {
    for (let seed = 1; seed <= 20; seed += 1) {
      const prng = new Prng(`exchange ${seed}`);
      const w = world({ price: 1000 });
      const owners = ["a", "b", "c"];
      for (const id of owners) w.join(id, 1_000_000_000);
      const plain = new PlainBook();
      const ownerOf = new Map<number, string>();
      for (let step = 0; step < 500; step += 1) {
        const context = `seed ${seed} step ${step}`;
        const owner = prng.pick(owners);
        const live = plain.orders.filter(
          (item) => ownerOf.get(item.id) === owner,
        );
        if (live.length > 0 && prng.chance(0.25)) {
          const { id } = prng.pick(live);
          w.exchange.cancel(owner, `c${id}`);
          plain.orders = plain.orders.filter((item) => item.id !== id);
          continue;
        }
        const side: Side = prng.chance(0.5) ? "buy" : "sell";
        const other: Side = side === "buy" ? "sell" : "buy";
        const price = fixed(990 + prng.int(21));
        const size = fixed(1 + prng.int(9));
        const tif = prng.pick(["gtc", "gtc", "ioc", "post-only"] as const);
        w.events.length = 0;
        w.exchange.place(owner, {
          clientId: `c${step}`,
          symbol: "BTC",
          side,
          size,
          price,
          tif,
          reduceOnly: false,
        });
        ownerOf.set(step, owner);
        const expected: string[] = [];
        let left: bigint = size;
        for (;;) {
          const maker = plain.first(other);
          if (
            left === 0n ||
            !maker ||
            !crosses(side, price, maker.price as Fixed)
          ) {
            break;
          }
          if (tif === "post-only") {
            left = 0n;
            break;
          }
          const traded = min(maker.remaining as Fixed, left as Fixed);
          if (ownerOf.get(maker.id) === owner) {
            maker.remaining = 0n;
          } else {
            expected.push(`c${maker.id}:${maker.price}:${traded}`);
            left -= traded;
            maker.remaining -= traded;
          }
          plain.orders = plain.orders.filter((item) => item.remaining > 0n);
        }
        if (left > 0n && tif !== "ioc") {
          plain.orders.push({ id: step, side, price, remaining: left });
        }
        const trades = w.events.flatMap((event) => {
          if (event.type !== "trade") return [];
          const maker = side === "buy" ? event.seller : event.buyer;
          return [`${maker.clientId}:${event.price}:${event.size}`];
        });
        expect(trades, context).toEqual(expected);
      }
      const left = plain.orders.reduce((sum, item) => sum + item.remaining, 0n);
      const { bids, asks } = w.exchange.book("BTC", 100);
      const shown = [...bids, ...asks].reduce(
        (sum, level) => sum + level.size,
        0n,
      );
      expect(shown, `seed ${seed}`).toBe(left);
    }
  });
});
