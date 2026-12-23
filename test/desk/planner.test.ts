import { expect, it } from "vitest";
import {
  abs,
  add,
  type Fixed,
  fixed,
  fromFloat,
  mul,
  neg,
  toNumber,
  ZERO,
} from "../../src/base/fixed.ts";
import { Prng } from "../../src/base/prng.ts";
import {
  depthTo,
  goalsOf,
  nextSlice,
  reducesFirst,
  sweep,
} from "../../src/desk/planner.ts";
import type { BookLevel, Instrument } from "../../src/market/index.ts";
import {
  isPrice,
  isSize,
  perpMarket,
  roundPrice,
} from "../../src/venue/index.ts";

const RUNS = 3000;

// Both ends included.
function whole(prng: Prng, low: number, high: number): number {
  return low + prng.int(high - low + 1);
}

function instrumentOf(prng: Prng): Instrument {
  return perpMarket("AAA", {
    sizeDecimals: whole(prng, 0, 5),
    maxLeverage: 20,
    minNotional: fixed(whole(prng, 1, 50)),
  }).instrument;
}

function levelsOf(
  prng: Prng,
  instrument: Instrument,
  middle: number,
  side: "buy" | "sell",
): BookLevel[] {
  const levels = new Map<Fixed, BookLevel>();
  const count = whole(prng, 0, 8);
  for (let level = 1; level <= count; level += 1) {
    const off = 1 + (side === "buy" ? -1 : 1) * level * 0.0007;
    const price = roundPrice(
      instrument,
      fromFloat(middle * off),
      side === "buy" ? "floor" : "ceil",
    );
    const lots = 10 ** -instrument.sizeDecimals * whole(prng, 1, 5000);
    const size = fixed(lots.toFixed(instrument.sizeDecimals));
    if (price > 0n && size > 0n) levels.set(price, { price, size });
  }
  return [...levels.values()];
}

it("only ever plans an order that the venue takes and the limits allow", () => {
  for (let seed = 1; seed <= RUNS; seed += 1) {
    const prng = new Prng(seed);
    const instrument = instrumentOf(prng);
    const middle = 10 ** (prng.next() * 6 - 1);
    const mark = roundPrice(instrument, fromFloat(middle), "floor");
    if (mark === 0n) continue;
    const book = {
      symbol: "AAA",
      t: 0,
      bids: levelsOf(prng, instrument, middle, "buy"),
      asks: levelsOf(prng, instrument, middle, "sell"),
    };
    const unit = 10 ** -instrument.sizeDecimals;
    const lots = (most: number): Fixed =>
      fixed((unit * whole(prng, -most, most)).toFixed(instrument.sizeDecimals));
    const held = lots(20_000);
    const goal = lots(20_000);
    const maxOrderNotional = fixed(whole(prng, 100, 20_000));
    const execution = {
      participation: 0.05 + prng.next() * 0.9,
      slippage: 0.0005 + prng.next() * 0.01,
    };
    const next = nextSlice({
      goal,
      held,
      instrument,
      mark,
      book,
      maxOrderNotional,
      execution,
    });
    const label = `seed ${seed}`;
    if (goal === held) expect(next.kind, label).toBe("done");
    if (next.kind !== "send") continue;
    const { side, size, price, reduceOnly } = next.slice;
    expect(isSize(instrument, size), label).toBe(true);
    expect(isPrice(instrument, price), label).toBe(true);
    expect(side, label).toBe(goal > held ? "buy" : "sell");
    expect(reduceOnly, label).toBe(reducesFirst(held, goal));
    // It never gets past the goal, nor through zero in one order.
    const after = add(held, side === "buy" ? size : neg(size));
    expect(side === "buy" ? after <= goal : after >= goal, label).toBe(true);
    if (reduceOnly) {
      expect(held > 0n ? after >= 0n : after <= 0n, label).toBe(true);
    } else {
      expect(mul(size, price) >= instrument.minNotional, label).toBe(true);
    }
    expect(mul(size, price, "floor") <= maxOrderNotional, label).toBe(true);
    const levels = side === "buy" ? book.asks : book.bids;
    const depth = toNumber(depthTo(levels, side, price));
    expect(toNumber(size), label).toBeLessThanOrEqual(
      depth * execution.participation * (1 + 1e-9),
    );
  }
});

it("comes to the goal in the end, as close as the venue lets it", () => {
  for (let seed = 1; seed <= 300; seed += 1) {
    const prng = new Prng(seed);
    const { instrument } = perpMarket("AAA", {
      sizeDecimals: 2,
      maxLeverage: 20,
    });
    const mark = fixed(whole(prng, 20, 500));
    const price = (factor: number): Fixed =>
      roundPrice(instrument, fromFloat(toNumber(mark) * factor), "floor");
    const size = fixed(whole(prng, 50, 400));
    const book = {
      symbol: "AAA",
      t: 0,
      bids: [{ price: price(0.9995), size }],
      asks: [{ price: price(1.0005), size }],
    };
    let held = fixed(whole(prng, -300, 300));
    const goal = fixed(whole(prng, -300, 300));
    let steps = 0;
    for (;;) {
      const next = nextSlice({
        goal,
        held,
        instrument,
        mark,
        book,
        maxOrderNotional: fixed(5000),
        execution: { participation: 0.3, slippage: 0.002 },
      });
      if (next.kind !== "send") break;
      const { slice } = next;
      held = add(held, slice.side === "buy" ? slice.size : neg(slice.size));
      steps += 1;
      expect(steps, `seed ${seed}`).toBeLessThan(500);
    }
    const rest = mul(abs(add(goal, neg(held))), mark);
    expect(rest < instrument.minNotional, `seed ${seed}`).toBe(true);
  }
});

const { instrument } = perpMarket("AAA", { sizeDecimals: 2, maxLeverage: 20 });
const input = {
  equity: fixed(100_000),
  instruments: new Map([["AAA", instrument]]),
  quotes: new Map([["AAA", { t: 0, mark: fixed(100) }]]),
  maxGross: 0.5,
  band: 0.01,
};

it("turns weights into lots, scaled down together at the gross limit", () => {
  const instruments = new Map([
    ["AAA", instrument],
    ["BBB", { ...instrument, symbol: "BBB" }],
  ]);
  const quotes = new Map([
    ["AAA", { t: 0, mark: fixed(100) }],
    ["BBB", { t: 0, mark: fixed(300) }],
  ]);
  const targets = new Map([
    ["AAA", 0.6],
    ["BBB", -0.4],
  ]);
  const { goals, left } = goalsOf({
    ...input,
    instruments,
    quotes,
    targets,
    held: new Map(),
  });
  // 1.0 wanted and 0.5 allowed: 30,000 of one and 20,000 of the other, and
  // 66.666... is cut to the lot below.
  expect(goals.get("AAA")).toBe(fixed(300));
  expect(goals.get("BBB")).toBe(fixed("-66.66"));
  expect(left.size).toBe(0);
});

it("leaves alone what is close, too small, or without a price", () => {
  const leave = (weight: number, held: number, more = {}) =>
    goalsOf({
      ...input,
      ...more,
      targets: new Map([["AAA", weight]]),
      held: new Map([["AAA", fixed(held)]]),
    }).left.get("AAA");
  expect(leave(0.1, 95)).toBe("inside the band");
  expect(leave(0.1, 89)).toBeUndefined();
  expect(leave(0.1, 0, { band: 0, equity: fixed(50) })).toBe(
    "below the smallest order",
  );
  expect(leave(0.1, 0, { quotes: new Map() })).toBe("no price");
  expect(leave(0.1, 0, { instruments: new Map() })).toBe(
    "the venue does not list it",
  );
  expect(leave(0.1, 0, { equity: ZERO })).toBe("the account is worth nothing");
});

it("closes a position whose target is zero, however small it is", () => {
  const { goals } = goalsOf({
    ...input,
    targets: new Map(),
    held: new Map([["AAA", fixed("0.01")]]),
  });
  expect(goals.get("AAA")).toBe(ZERO);
});

it("fills a shadow order level by level up to its price", () => {
  const level = (price: number, size: number): BookLevel => ({
    price: fixed(price),
    size: fixed(size),
  });
  const asks = [level(100, 2), level(101, 3), level(102, 5)];
  expect(sweep(asks, "buy", fixed(101), fixed(4))).toEqual({
    size: fixed(4),
    notional: fixed(402),
  });
  expect(sweep(asks, "buy", fixed(101), fixed(9))).toEqual({
    size: fixed(5),
    notional: fixed(503),
  });
  expect(sweep(asks, "buy", fixed(99), fixed(1)).size).toBe(ZERO);
});
