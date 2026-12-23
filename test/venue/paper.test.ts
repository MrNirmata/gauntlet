import { describe, expect, it } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { type Fixed, fixed, toNumber } from "../../src/base/fixed.ts";
import { Prng } from "../../src/base/prng.ts";
import type {
  BookSnapshot,
  CandleSeries,
  Side,
} from "../../src/market/types.ts";
import { CandleMarket, playTape } from "../../src/venue/candles.ts";
import { Exchange } from "../../src/venue/exchange.ts";
import { PaperVenue, type PaperVenueOptions } from "../../src/venue/paper.ts";
import { type MarketUpdate, QuoteFeed } from "../../src/venue/quotes.ts";
import { BTC } from "../../src/venue/rules.ts";
import type { OrderRequest, VenueEvent } from "../../src/venue/types.ts";

const START = 1_735_689_600_000;
type Levels = readonly (readonly [number, number])[];

function snapshot(t: number, bids: Levels, asks: Levels): MarketUpdate {
  const levels = (side: Levels): BookSnapshot["bids"] =>
    side.map(([price, size]) => ({ price: fixed(price), size: fixed(size) }));
  return {
    type: "book",
    book: { t, symbol: "BTC", bids: levels(bids), asks: levels(asks) },
  };
}

function print(
  t: number,
  side: Side,
  price: number,
  size: number,
): MarketUpdate {
  return {
    type: "trade",
    trade: {
      t,
      symbol: "BTC",
      price: fixed(price),
      size: fixed(size),
      side,
      id: `${t}`,
    },
  };
}

function order(
  clientId: string,
  side: Side,
  size: number,
  price: number,
  extra: Partial<OrderRequest> = {},
): OrderRequest {
  return {
    clientId,
    symbol: "BTC",
    side,
    size: fixed(size),
    price: fixed(price),
    tif: "gtc",
    reduceOnly: false,
    ...extra,
  };
}

function paper(options: Partial<PaperVenueOptions> = {}): {
  clock: VirtualClock;
  venue: PaperVenue;
  quote(bids: Levels, asks: Levels): boolean;
} {
  const clock = new VirtualClock(START);
  const venue = new PaperVenue({
    clock,
    prng: new Prng(1),
    markets: [BTC],
    deposit: fixed(100_000),
    maxQuoteAgeMs: 2000,
    ...options,
  });
  const quote = (bids: Levels, asks: Levels): boolean =>
    venue.push(snapshot(clock.now(), bids, asks));
  quote([[50_000, 5]], [[50_010, 5]]);
  venue.push({ type: "mark", t: START, symbol: "BTC", mark: fixed(50_005) });
  return { clock, venue, quote };
}

describe("paper venue", () => {
  it("fills against the quotes it was given, level by level", async () => {
    const { venue, quote } = paper();
    quote(
      [[50_000, 5]],
      [
        [50_010, 1],
        [50_020, 1],
      ],
    );
    const taken = await venue.place(
      order("x", "buy", 3, 50_020, { tif: "ioc" }),
    );
    expect(taken).toMatchObject({
      status: "cancelled",
      cancelReason: "ioc",
      filled: fixed(2),
      averagePrice: fixed(50_015),
    });
    // 100030 * 0.00045 = 45.0135.
    expect(venue.account().balance).toBe(fixed("99954.9865"));
    expect(venue.exchange.audit().difference).toBe(0n);
  });

  it("does not let the same size be taken twice from a recorded level", async () => {
    const { clock, venue, quote } = paper({ replenishMs: 1000 });
    await venue.place(order("1", "buy", 4, 50_010, { tif: "ioc" }));
    quote([[50_000, 5]], [[50_010, 5]]);
    expect(
      (await venue.place(order("2", "buy", 4, 50_010, { tif: "ioc" }))).filled,
    ).toBe(fixed(1));
    await clock.advance(1000);
    quote([[50_000, 5]], [[50_010, 5]]);
    expect(
      (await venue.place(order("3", "buy", 4, 50_010, { tif: "ioc" }))).filled,
    ).toBe(fixed(4));
  });

  it("puts a resting order behind the size that was there, and moves it up only by trades", async () => {
    const { clock, venue, quote } = paper();
    await venue.place(order("x", "buy", 2, 50_000));
    const filled = (): Fixed | undefined => venue.order("x")?.filled;
    const now = clock.now();
    venue.push(print(now, "sell", 50_000, 3));
    expect(filled()).toBe(0n);
    // Four more arrive behind us, then five go away. Those that leave are
    // taken to have stood behind us: two are still ahead.
    quote([[50_000, 6]], [[50_010, 5]]);
    quote([[50_000, 2]], [[50_010, 5]]);
    venue.push(print(now, "sell", 50_000, 2));
    expect(filled()).toBe(0n);
    venue.push(print(now, "sell", 50_000, 1));
    expect(filled()).toBe(fixed(1));
    // A buyer elsewhere in the book is nothing to us.
    venue.push(print(now, "buy", 50_010, 5));
    expect(filled()).toBe(fixed(1));
    // A print below our price has gone through it.
    venue.push(print(now, "sell", 49_990, 1));
    expect(filled()).toBe(fixed(2));
    expect(venue.account().positions[0]?.entryPrice).toBe(fixed(50_000));
  });

  it("goes behind a level that comes into view later", async () => {
    const { clock, venue, quote } = paper();
    await venue.place(order("deep", "buy", 1, 49_900));
    quote(
      [
        [49_950, 5],
        [49_900, 3],
      ],
      [[50_010, 5]],
    );
    venue.push(print(clock.now(), "sell", 49_900, 3));
    expect(venue.order("deep")?.filled).toBe(0n);
    venue.push(print(clock.now(), "sell", 49_900, 1));
    expect(venue.order("deep")?.status).toBe("filled");
  });

  it("stands first at a price that nobody quoted", async () => {
    const { clock, venue, quote } = paper();
    await venue.place(order("inside", "buy", 1, 50_005));
    quote(
      [
        [50_005, 4],
        [50_000, 5],
      ],
      [[50_010, 5]],
    );
    venue.push(print(clock.now(), "sell", 50_005, 1));
    expect(venue.order("inside")?.status).toBe("filled");
  });

  it("fills a resting order at its own price when the market moves through it", async () => {
    const { venue, quote } = paper();
    await venue.place(order("x", "buy", 1, 50_000));
    quote([[49_900, 5]], [[49_910, 5]]);
    expect(venue.order("x")).toMatchObject({
      status: "filled",
      averagePrice: fixed(50_000),
    });
    // As a maker: 50000 * 0.00015.
    expect(venue.account().balance).toBe(fixed("99992.5"));
  });

  it("does not take a book from the future, which would keep out all that follow", async () => {
    const { clock, venue, quote } = paper();
    expect(quote([[99, 1]], [[100, 1]])).toBe(true);
    const ahead = snapshot(START + 3_600_000, [[49, 1]], [[50, 1]]);
    expect(venue.push(ahead)).toBe(false);
    await clock.advance(1000);
    expect(quote([[98, 1]], [[99, 1]])).toBe(true);
    expect(venue.book("BTC")?.t).toBe(START + 1000);
    // Nothing but the future comes, and the market is as stale as without it.
    await clock.advance(3000);
    expect(venue.push(ahead)).toBe(false);
    const placing = venue.place(order("a", "buy", 1, 99, { tif: "ioc" }));
    await clock.advance(1000);
    expect((await placing).reject).toBe("halted");
  });

  it("refuses to fill on a stale quote, and starts again on a fresh one", async () => {
    const { clock, venue, quote } = paper();
    const heard: VenueEvent[] = [];
    venue.subscribe((event) => heard.push(event));
    await venue.place(order("long", "buy", 1, 50_010, { tif: "ioc" }));
    await venue.place(
      order("stop", "sell", 1, 49_000, {
        reduceOnly: true,
        tif: "ioc",
        trigger: { price: fixed(49_900), kind: "stop" },
      }),
    );
    await clock.advance(2000);
    expect(
      (await venue.place(order("last", "buy", 1, 50_010, { tif: "ioc" })))
        .status,
    ).toBe("filled");
    await clock.advance(1);
    expect(
      await venue.place(order("late", "buy", 1, 50_010, { tif: "ioc" })),
    ).toMatchObject({
      status: "rejected",
      reject: "halted",
    });
    expect(
      heard.some(
        (event) => event.type === "halt" && event.reason.includes("stale"),
      ),
    ).toBe(true);
    // The book says when it is from.
    expect(venue.book("BTC")?.t).toBe(START);
    // The mark is fresh and the book is not: the stop waits.
    venue.push({
      type: "mark",
      t: clock.now(),
      symbol: "BTC",
      mark: fixed(49_800),
    });
    expect(venue.order("stop")?.status).toBe("pending-trigger");
    // Too old to use when it gets here.
    expect(venue.push(snapshot(clock.now() - 2001, [[1, 1]], []))).toBe(false);
    expect(quote([[49_790, 5]], [[49_810, 5]])).toBe(true);
    venue.push({
      type: "mark",
      t: clock.now(),
      symbol: "BTC",
      mark: fixed(49_800),
    });
    expect(venue.order("stop")).toMatchObject({
      status: "filled",
      averagePrice: fixed(49_790),
    });
    expect(venue.droppedUpdates).toBe(1);
  });

  it("judges the age of the quote when the order arrives and not when it leaves", async () => {
    const delay = { floorMs: 1500, medianMs: 1500, sigma: 0 };
    const { clock, venue } = paper({ latency: { order: delay } });
    await clock.advance(1000);
    const placing = venue.place(order("x", "buy", 1, 50_010));
    await clock.advance(1500);
    expect((await placing).reject).toBe("halted");
  });

  it("refuses a book that is no book and drops one out of order", () => {
    const { clock, venue, quote } = paper();
    expect(() => quote([[50_010, 1]], [[50_010, 1]])).toThrow("crossed");
    expect(() =>
      quote(
        [
          [50_000, 1],
          [50_001, 1],
        ],
        [],
      ),
    ).toThrow("out of order");
    expect(() => quote([[50_000.55, 1]], [])).toThrow("bad price");
    expect(venue.push(snapshot(clock.now() - 1, [[49_000, 1]], []))).toBe(
      false,
    );
    expect(venue.book("BTC")?.bids[0]?.price).toBe(fixed(50_000));
  });

  it("clears like the exchange: funding, then liquidation into the quotes", async () => {
    const { clock, venue, quote } = paper({ deposit: fixed(2000) });
    await venue.place(order("x", "buy", 1, 50_010, { tif: "ioc" }));
    const before = venue.account().balance;
    venue.push({
      type: "funding",
      t: clock.now(),
      symbol: "BTC",
      rate: 0.0001,
    });
    // 1 * 50005 * 0.0001.
    expect(before - venue.account().balance).toBe(fixed("5.0005"));
    // Equity 1972.4955 - 1410 = 562.5 against a maintenance of 607.5.
    quote([[48_590, 5]], [[48_600, 5]]);
    venue.push({
      type: "mark",
      t: clock.now(),
      symbol: "BTC",
      mark: fixed(48_600),
    });
    expect(venue.account().positions).toEqual([]);
    expect(toNumber(venue.account().equity)).toBeGreaterThan(500);
    expect(venue.exchange.audit().difference).toBe(0n);
  });
});

type Bar = readonly [number, number, number, number];

function candles(bars: readonly Bar[], volume = 10_000): CandleSeries {
  const column = (pick: (bar: Bar, index: number) => number): Float64Array =>
    Float64Array.from(bars, pick);
  return {
    symbol: "BTC",
    intervalMs: 3_600_000,
    length: bars.length,
    t: column((_, index) => START + index * 3_600_000),
    open: column((bar) => bar[0]),
    high: column((bar) => bar[1]),
    low: column((bar) => bar[2]),
    close: column((bar) => bar[3]),
    volume: column(() => volume),
  };
}

function candleWorld(series: CandleSeries, against?: string) {
  const clock = new VirtualClock(START);
  const exchange = new Exchange({
    clock,
    markets: [BTC],
    pricing: "external",
    insuranceFund: fixed(0),
  });
  exchange.openAccount("me");
  exchange.deposit("me", fixed(100_000));
  const feed = new QuoteFeed({ exchange, now: () => clock.now() });
  const market = new CandleMarket({
    exchange,
    feed,
    clock,
    series,
    ...(against ? { against } : {}),
  });
  return { clock, exchange, market };
}

describe("candle replay", () => {
  it("does not fill a limit order that the bar only touches", async () => {
    // Half a spread at 49000 is 9.8, so the lowest ask is 49010.
    for (const [price, status] of [
      [49_000, "open"],
      [49_009, "open"],
      [49_010, "filled"],
    ] as const) {
      const { exchange, market } = candleWorld(
        candles([
          [50_000, 50_100, 49_900, 50_000],
          [50_000, 50_100, 49_000, 50_000],
        ]),
      );
      await market.playBar();
      exchange.place("me", order("x", "buy", 1, price));
      await market.playBar();
      expect(exchange.order("me", "x")?.status, String(price)).toBe(status);
    }
  });

  it("hits the stop first in a bar that holds both the stop and the target", async () => {
    for (const side of ["buy", "sell"] as const) {
      // Each bar closes the way that favours the position, which is where the
      // usual rule would be kind.
      const last: Bar =
        side === "buy"
          ? [50_000, 52_000, 48_000, 48_100]
          : [50_000, 52_000, 48_000, 51_900];
      const { exchange, market } = candleWorld(
        candles([[50_000, 50_100, 49_900, 50_000], last]),
        "me",
      );
      await market.playBar();
      const out = side === "buy" ? "sell" : "buy";
      const sign = side === "buy" ? 1 : -1;
      expect(
        exchange.place(
          "me",
          order("in", side, 1, 50_000 + 100 * sign, { tif: "ioc" }),
        ).status,
      ).toBe("filled");
      for (const [id, kind, distance] of [
        ["stop", "stop", -1000],
        ["target", "take-profit", 1000],
      ] as const) {
        exchange.place(
          "me",
          order(id, out, 1, 50_000 + distance * sign - 500 * sign, {
            tif: "ioc",
            reduceOnly: true,
            trigger: { price: fixed(50_000 + distance * sign), kind },
          }),
        );
      }
      await market.playBar();
      expect(exchange.order("me", "stop")?.filled, side).toBe(fixed(1));
      expect(exchange.order("me", "target")?.cancelReason, side).toBe(
        "reduce-only",
      );
    }
  });

  it("visits open, both extremes and close inside the bar, and pays the funding that falls in it", async () => {
    const { clock, exchange, market } = candleWorld(
      candles([[50_000, 51_000, 49_000, 50_500]]),
    );
    const marks: number[] = [];
    exchange.onEvent((event) => {
      if (event.type === "mark") marks.push(toNumber(event.mark));
    });
    await market.playBar();
    expect(marks[0]).toBe(50_000);
    expect(Math.min(...marks)).toBe(49_000);
    expect(Math.max(...marks)).toBe(51_000);
    expect(marks.at(-1)).toBe(50_500);
    // It rose, so the low came first.
    expect(marks.indexOf(49_000)).toBeLessThan(marks.indexOf(51_000));
    expect(clock.now()).toBe(START + 3_600_000 - 1);
    expect(await market.playBar()).toBe(false);
  });

  it("shows no size for a bar in which nothing traded", async () => {
    const { exchange, market } = candleWorld(
      candles([[50_000, 50_100, 49_900, 50_000]], 0),
    );
    await market.playBar();
    expect(exchange.book("BTC")).toMatchObject({ bids: [], asks: [] });
  });
});

describe("tape replay", () => {
  it("plays each update at its own time and refuses to go back", async () => {
    const { clock, venue } = paper();
    const tape = [
      snapshot(START + 100, [[50_000, 1]], [[50_010, 1]]),
      print(START + 250, "sell", 50_000, 2),
      print(START + 400, "sell", 50_000, 1),
    ];
    const running = playTape(clock, tape.slice(0, 1), venue);
    expect(await running).toBe(1);
    await venue.place(order("x", "buy", 2, 50_000));
    expect(await playTape(clock, tape.slice(1), venue)).toBe(2);
    // One stood ahead, so one of the first print and one of the second.
    expect(venue.order("x")).toMatchObject({
      status: "filled",
      updatedAt: START + 400,
    });
    await expect(playTape(clock, tape, venue)).rejects.toThrow("back in time");
  });
});
