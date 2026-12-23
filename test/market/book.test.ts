import { describe, expect, it } from "vitest";
import { type Fixed, fixed, formatFixed } from "../../src/base/fixed.ts";
import { Prng } from "../../src/base/prng.ts";
import { OrderBook } from "../../src/market/book.ts";
import type { BookLevel, Side } from "../../src/market/types.ts";

const UNIT = 100_000_000n;

// The slow and obvious book: two maps, sorted on every question.
class NaiveBook {
  readonly bids = new Map<bigint, bigint>();
  readonly asks = new Map<bigint, bigint>();

  set(side: Side, price: bigint, size: bigint): void {
    const levels = side === "buy" ? this.bids : this.asks;
    if (size === 0n) levels.delete(price);
    else levels.set(price, size);
  }

  sorted(side: Side): [bigint, bigint][] {
    const down = side === "buy";
    return [...(down ? this.bids : this.asks)].sort(([a], [b]) =>
      a === b ? 0 : a < b === down ? 1 : -1,
    );
  }

  sweep(taker: Side, size: bigint, limit: bigint) {
    let left = size;
    let cost = 0n;
    for (const [price, held] of this.sorted(taker === "buy" ? "sell" : "buy")) {
      if (taker === "buy" ? price > limit : price < limit) break;
      const rest = left > held ? left - held : 0n;
      cost += (left - rest) * price;
      left = rest;
    }
    return { filled: size - left, cost };
  }
}

function level(price: string, size: string): BookLevel {
  return { price: fixed(price), size: fixed(size) };
}

describe("OrderBook", () => {
  it("matches a naive book under random updates and snapshots", () => {
    for (let seed = 0; seed < 30; seed += 1) {
      const prng = new Prng(seed);
      const book = new OrderBook("BTC");
      const naive = new NaiveBook();
      for (let step = 0; step < 400; step += 1) {
        const label = `seed ${seed}, step ${step}`;
        if (prng.chance(0.02)) {
          naive.bids.clear();
          naive.asks.clear();
          for (let count = prng.int(20); count > 0; count -= 1) {
            naive.set(
              "buy",
              BigInt(1 + prng.int(60)) * UNIT,
              BigInt(1 + prng.int(1e9)),
            );
            naive.set(
              "sell",
              BigInt(40 + prng.int(60)) * UNIT,
              BigInt(1 + prng.int(1e9)),
            );
          }
          const levels = (side: Side): BookLevel[] =>
            naive.sorted(side).map(([price, size]) => ({
              price: price as Fixed,
              size: size as Fixed,
            }));
          book.applySnapshot({
            t: step,
            symbol: "BTC",
            bids: levels("buy"),
            asks: levels("sell"),
          });
        } else {
          const side = prng.pick(["buy", "sell"] as const);
          const price =
            BigInt(side === "buy" ? 1 + prng.int(60) : 40 + prng.int(60)) *
            UNIT;
          const size = prng.chance(0.4) ? 0n : BigInt(1 + prng.int(1e9));
          naive.set(side, price, size);
          expect(
            book.update(side, price as Fixed, size as Fixed, step),
            label,
          ).toBe(true);
        }
        const flat = (rows: readonly BookLevel[]) =>
          rows.map(({ price, size }) => [price, size]);
        const shown = book.snapshot();
        expect(flat(shown.bids), label).toEqual(naive.sorted("buy"));
        expect(flat(shown.asks), label).toEqual(naive.sorted("sell"));
        const bid = naive.sorted("buy")[0]?.[0];
        const ask = naive.sorted("sell")[0]?.[0];
        expect(book.state() === "crossed", label).toBe(
          bid !== undefined && ask !== undefined && bid > ask,
        );
        const taker = prng.pick(["buy", "sell"] as const);
        const size = BigInt(1 + prng.int(4e9));
        const limit = BigInt(1 + prng.int(100)) * UNIT;
        const sweep = book.sweep(taker, size as Fixed, limit as Fixed);
        const expected = naive.sweep(taker, size, limit);
        expect(sweep.filled, label).toBe(expected.filled);
        if (expected.filled > 0n) {
          const exact = Number(expected.cost) / Number(expected.filled);
          expect(Math.abs(Number(sweep.average) - exact), label).toBeLessThan(
            2,
          );
          const against =
            (sweep.average as bigint) * expected.filled - expected.cost;
          expect(taker === "buy" ? against >= 0n : against <= 0n, label).toBe(
            true,
          );
        }
        const within = naive
          .sorted(taker)
          .filter(([price]) =>
            taker === "buy" ? price >= limit : price <= limit,
          )
          .reduce((sum, [, held]) => sum + held, 0n);
        expect(book.sizeWithin(taker, limit as Fixed), label).toBe(within);
      }
    }
  });

  it("computes the microprice, imbalance, and a sweep by hand", () => {
    const book = new OrderBook("ETH");
    book.applySnapshot({
      t: 1,
      symbol: "ETH",
      bids: [level("100", "3"), level("99", "5")],
      asks: [level("101", "1"), level("102", "2")],
    });
    expect(book.mid()).toBe(100.5);
    expect(formatFixed(book.spread() as Fixed)).toBe("1");
    expect(book.microprice()).toBe(100.75);
    expect(book.imbalance()).toBe(0.5);
    expect(book.imbalance(2)).toBeCloseTo(5 / 11, 12);
    const buy = book.sweep("buy", fixed("2.5"));
    expect(formatFixed(buy.notional)).toBe("254");
    expect(formatFixed(buy.average as Fixed)).toBe("101.6");
    expect(buy.levels).toBe(2);
    const short = book.sweep("buy", fixed(10));
    expect(formatFixed(short.filled)).toBe("3");
    const limited = book.sweep("sell", fixed(10), fixed(100));
    expect(formatFixed(limited.filled)).toBe("3");
    expect(formatFixed(limited.worst as Fixed)).toBe("100");
  });

  it("has no mid, spread, or microprice when it is crossed, locked, or one-sided", () => {
    const book = new OrderBook("ETH");
    expect(book.state()).toBe("empty");
    book.update("buy", fixed(100), fixed(1), 1);
    expect(book.state()).toBe("one-sided");
    book.update("sell", fixed(100), fixed(1), 2);
    expect(book.state()).toBe("locked");
    book.update("sell", fixed(99), fixed(1), 3);
    expect(book.state()).toBe("crossed");
    expect([book.mid(), book.spread(), book.microprice()]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    book.update("buy", fixed(100), fixed(0), 4);
    expect(book.state()).toBe("one-sided");
  });

  it("leaves the book alone when an update is late or makes no sense", () => {
    const book = new OrderBook("ETH");
    const snapshot = {
      t: 10,
      symbol: "ETH",
      bids: [level("100", "3")],
      asks: [level("101", "1")],
    };
    book.applySnapshot(snapshot);
    expect(book.applySnapshot({ ...snapshot, t: 9, bids: [] })).toBe(false);
    expect(book.update("buy", fixed(100), fixed(9), 9)).toBe(false);
    expect(() => book.applySnapshot({ ...snapshot, symbol: "BTC" })).toThrow();
    expect(() => book.update("buy", fixed(-1), fixed(1), 11)).toThrow();
    const deep = Array.from({ length: 10_001 }, (_, i) =>
      level(`${i + 200}`, "1"),
    );
    expect(() =>
      book.applySnapshot({ ...snapshot, t: 11, bids: [], asks: deep }),
    ).toThrow("10000 levels");
    expect(book.snapshot()).toEqual(snapshot);
  });
});
