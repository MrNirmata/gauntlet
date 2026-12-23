import { describe, expect, it } from "vitest";
import { fixed } from "../../src/base/fixed.ts";
import { BTC, isPrice, perpMarket, roundPrice } from "../../src/venue/rules.ts";
import type { OrderRequest, RejectReason } from "../../src/venue/types.ts";
import { sizeOf, type World, world } from "./world.ts";

function pair(): World {
  const w = world();
  w.join("a", 100_000);
  w.join("b", 100_000);
  return w;
}

function state(w: World, account: string, clientId: string) {
  return w.exchange.order(account, clientId);
}

describe("prices and sizes", () => {
  it("allows five significant figures, the decimals of the instrument, and any integer", () => {
    // Size has 5 decimals, so a price has at most one.
    const { instrument } = BTC;
    const cases: [string, boolean][] = [
      ["50000", true],
      ["123456", true],
      ["1234567", true],
      ["50000.1", false],
      ["9999.1", true],
      ["9999.12", false],
      ["0", false],
      ["-5", false],
    ];
    for (const [price, valid] of cases) {
      expect(isPrice(instrument, fixed(price)), price).toBe(valid);
    }
    const fine = perpMarket("X", {
      sizeDecimals: 0,
      maxLeverage: 3,
    }).instrument;
    expect(isPrice(fine, fixed("0.001234"))).toBe(true);
    expect(isPrice(fine, fixed("0.0012345"))).toBe(false);
    expect(isPrice(fine, fixed("1.2345"))).toBe(true);
    expect(isPrice(fine, fixed("1.23456"))).toBe(false);
    expect(roundPrice(fine, fixed("1.23456"), "floor")).toBe(fixed("1.2345"));
    expect(roundPrice(fine, fixed("1.23456"), "ceil")).toBe(fixed("1.2346"));
    expect(roundPrice(instrument, fixed("50000.7"), "ceil")).toBe(
      fixed(50_001),
    );
  });
});

describe("markets", () => {
  it("refuses one whose numbers would not add up", () => {
    const tier = (above: number, maxLeverage: number) => ({
      above: fixed(above),
      maxLeverage,
    });
    const bad = [
      [],
      [BTC, BTC],
      [perpMarket("X", { sizeDecimals: 7, maxLeverage: 3 })],
      [perpMarket("X", { sizeDecimals: 0, maxLeverage: 2.5 })],
      [perpMarket("X", { sizeDecimals: 0, maxLeverage: 5, tiers: [] })],
      [
        perpMarket("X", {
          sizeDecimals: 0,
          maxLeverage: 5,
          tiers: [tier(0, 5), tier(100, 5)],
        }),
      ],
    ];
    for (const [index, markets] of bad.entries()) {
      expect(() => world({ markets }), String(index)).toThrow(/market/);
    }
  });
});

describe("rejections", () => {
  const cases: [RejectReason, (w: World) => Partial<OrderRequest>][] = [
    ["unknown-symbol", () => ({ symbol: "DOGE" })],
    ["bad-price", () => ({ price: fixed("50000.5") })],
    ["bad-size", () => ({ size: fixed("0.000001") })],
    ["min-notional", () => ({ size: fixed("0.00019") })],
    ["insufficient-margin", () => ({ size: fixed(81) })],
    [
      "would-take",
      (w) => {
        w.order("b", "sell", 1, 50_000);
        return { tif: "post-only" };
      },
    ],
    ["would-increase", () => ({ reduceOnly: true })],
    // 95% of 50000 is 47500, so 97500 is the last price allowed.
    ["price-band", () => ({ price: fixed(97_501) })],
    [
      "halted",
      (w) => {
        w.exchange.halt("BTC", "test");
        return {};
      },
    ],
    [
      "too-many-orders",
      (w) => {
        for (let index = 0; index < 1000; index += 1) {
          w.order("a", "buy", 0.001, 40_000);
        }
        return {};
      },
    ],
  ];
  for (const [reason, prepare] of cases) {
    it(`rejects with ${reason} and leaves nothing behind`, () => {
      const w = pair();
      const extra = prepare(w);
      const open = w.exchange.openOrders("a").length;
      const order = w.order("a", "buy", 1, 50_000, { clientId: "x", ...extra });
      expect(order).toMatchObject({
        status: "rejected",
        reject: reason,
        filled: 0n,
      });
      expect(w.exchange.openOrders("a")).toHaveLength(open);
      expect(sizeOf(w.exchange, "a")).toBe(0n);
      // The answer to the same request is the same answer.
      expect(state(w, "a", "x")).toEqual(order);
    });
  }

  it("accepts each order just inside the limit", () => {
    const w = pair();
    // 0.0002 * 50000 is the minimum of 10.
    expect(w.order("a", "buy", 0.0002, 50_000).status).toBe("open");
    expect(w.order("a", "buy", 0.0002, 97_500).status).toBe("open");
    // 100000 at 40x carries 80 less the fees and the two orders above.
    expect(w.order("a", "buy", 77, 50_000).status).toBe("open");
  });

  it("does not accept leverage above the tier of the position", () => {
    const w = world();
    w.join("a", 100_000_000);
    // 3001 * 50000 is over 150 million, where 20x is the most.
    expect(w.order("a", "buy", 3001, 50_000).reject).toBe(
      "insufficient-margin",
    );
    w.exchange.setLeverage("a", "BTC", 20);
    expect(w.order("a", "buy", 3001, 50_000).status).toBe("open");
    expect(() => w.exchange.setLeverage("a", "BTC", 41)).toThrow("1 to 40");
  });

  it("throws on a request that is no order", () => {
    const w = pair();
    for (const extra of [
      { clientId: "" },
      { clientId: "x".repeat(129) },
      { clientId: "exchange:liquidation:1" },
      { side: "hold" as "buy" },
      { tif: "fok" as "gtc" },
    ]) {
      expect(() => w.order("a", "buy", 1, 50_000, extra)).toThrow();
    }
    expect(() => w.order("nobody", "buy", 1, 50_000)).toThrow("no account");
  });
});

describe("client ids", () => {
  it("returns the first order when the same request comes again", () => {
    const w = pair();
    const first = w.order("a", "buy", 1, 49_000, { clientId: "once" });
    const second = w.order("a", "buy", 1, 49_000, { clientId: "once" });
    expect(second).toEqual(first);
    expect(w.exchange.openOrders("a")).toHaveLength(1);
    w.exchange.cancel("a", "once");
    expect(w.order("a", "buy", 1, 49_000, { clientId: "once" }).status).toBe(
      "cancelled",
    );
    expect(() => w.order("a", "buy", 2, 49_000, { clientId: "once" })).toThrow(
      "different order",
    );
    // Ids belong to an account.
    expect(w.order("b", "buy", 2, 49_000, { clientId: "once" }).status).toBe(
      "open",
    );
  });
});

describe("memory", () => {
  it("forgets the oldest finished order after fifty thousand", () => {
    const w = pair();
    const send = (id: string, price = 40_000): string =>
      w.order("a", "buy", 1, price, { clientId: id, tif: "ioc" }).status;
    w.order("a", "buy", 1, 40_000, { clientId: "resting" });
    send("first");
    for (let index = 1; index < 50_000; index += 1) send(`i${index}`);
    // Still the same order, so a different one with its id is refused.
    expect(() => send("first", 41_000)).toThrow("different order");
    send("one more");
    expect(send("first", 41_000)).toBe("cancelled");
    expect(state(w, "a", "resting")?.status).toBe("open");
  });
});

describe("time in force and priority", () => {
  it("fills the best price first and the oldest order at a price first", () => {
    const w = pair();
    w.join("c", 100_000);
    w.order("a", "sell", 1, 50_010, { clientId: "worse" });
    w.order("a", "sell", 1, 50_000, { clientId: "first" });
    w.order("b", "sell", 1, 50_000, { clientId: "second" });
    const taker = w.order("c", "buy", 2.5, 50_020, { tif: "ioc" });
    // (1 + 1) at 50000 and 0.5 at 50010.
    expect(taker).toMatchObject({
      status: "filled",
      averagePrice: fixed(50_002),
    });
    expect(state(w, "a", "first")?.status).toBe("filled");
    expect(state(w, "b", "second")?.status).toBe("filled");
    expect(state(w, "a", "worse")).toMatchObject({
      status: "open",
      filled: fixed("0.5"),
    });
  });

  it("cancels what an ioc order did not fill and rests what a gtc order did not", () => {
    const w = pair();
    w.order("b", "sell", 1, 50_000);
    expect(w.order("a", "buy", 3, 50_000, { tif: "ioc" })).toMatchObject({
      status: "cancelled",
      cancelReason: "ioc",
      filled: fixed(1),
    });
    w.order("b", "sell", 1, 50_000);
    expect(w.order("a", "buy", 3, 50_000)).toMatchObject({
      status: "open",
      filled: fixed(1),
    });
    expect(w.exchange.book("BTC").bids).toEqual([
      { price: fixed(50_000), size: fixed(2) },
    ]);
  });

  it("cancels the resting order when an account meets itself", () => {
    const w = pair();
    w.order("a", "sell", 1, 50_000, { clientId: "own" });
    w.order("b", "sell", 1, 50_001);
    const taker = w.order("a", "buy", 1, 50_001, { tif: "ioc" });
    expect(state(w, "a", "own")).toMatchObject({
      status: "cancelled",
      cancelReason: "self-trade",
      filled: 0n,
    });
    // It went on to the order behind.
    expect(taker).toMatchObject({
      status: "filled",
      averagePrice: fixed(50_001),
    });
  });

  it("cancels a resting order whose margin is gone and fills the next", () => {
    const w = pair();
    w.join("thin", 1300);
    w.order("thin", "buy", 1, 50_000, { clientId: "thin" });
    w.order("a", "buy", 1, 50_000, { clientId: "good" });
    // Bought at 50000 with the mark at 48000 it would be 2000 down at once.
    w.mark(48_000);
    w.order("b", "sell", 1, 50_000, { tif: "ioc" });
    expect(state(w, "thin", "thin")).toMatchObject({
      status: "cancelled",
      cancelReason: "margin",
      filled: 0n,
    });
    expect(state(w, "a", "good")?.status).toBe("filled");
  });

  it("does not let an account sell its position to a friend for less than it has", () => {
    const w = world();
    w.join("a", 2000);
    w.join("b", 1_000_000);
    w.order("b", "sell", 1, 50_000);
    w.order("a", "buy", 1, 50_000, { tif: "ioc" });
    w.order("b", "buy", 1, 40_000);
    // It would leave a with about -8000, and somebody would have to pay that.
    expect(
      w.order("a", "sell", 1, 40_000, { tif: "ioc", reduceOnly: true }),
    ).toMatchObject({
      status: "cancelled",
      cancelReason: "margin",
      filled: 0n,
    });
  });
});

describe("modify", () => {
  it("keeps the place in the queue when the size goes down, and loses it otherwise", () => {
    const w = pair();
    w.join("c", 1_000_000);
    w.order("a", "buy", 2, 50_000, { clientId: "a" });
    w.order("b", "buy", 1, 50_000, { clientId: "b" });
    expect(
      w.exchange.modify("a", "a", { size: fixed(1) }).reject,
    ).toBeUndefined();
    w.order("c", "sell", 0.5, 50_000, { tif: "ioc" });
    expect(state(w, "a", "a")?.filled).toBe(fixed("0.5"));
    w.exchange.modify("a", "a", { size: fixed(3) });
    w.order("c", "sell", 0.5, 50_000, { tif: "ioc" });
    expect(state(w, "a", "a")?.filled).toBe(fixed("0.5"));
    expect(state(w, "b", "b")?.filled).toBe(fixed("0.5"));
    expect(w.exchange.book("BTC").bids).toEqual([
      { price: fixed(50_000), size: fixed(3) },
    ]);
  });

  it("trades at once when the new price crosses", () => {
    const w = pair();
    w.order("b", "sell", 1, 50_100);
    w.order("a", "buy", 1, 50_000, { clientId: "a" });
    expect(
      w.exchange.modify("a", "a", { price: fixed(50_100) }).order.status,
    ).toBe("filled");
  });

  it("leaves the order alone when it refuses", () => {
    const w = pair();
    w.order("b", "sell", 1, 50_100);
    const before = w.order("a", "buy", 1, 50_000, {
      clientId: "a",
      tif: "post-only",
    });
    const refusals = [
      [{ price: fixed(50_100) }, "would-take"],
      [{ price: fixed("50000.5") }, "bad-price"],
      [{ size: fixed("0.0000001") }, "bad-size"],
      [{ size: fixed(100) }, "insufficient-margin"],
      [{ price: fixed(99_000) }, "price-band"],
      [{ size: fixed("0.0001"), price: fixed(49_000) }, "min-notional"],
      [{ triggerPrice: fixed(49_000) }, "bad-price"],
    ] as const;
    for (const [change, reason] of refusals) {
      expect(w.exchange.modify("a", "a", change), reason).toEqual({
        order: before,
        reject: reason,
      });
    }
    w.exchange.cancel("a", "a");
    expect(() => w.exchange.modify("a", "a", { size: fixed(2) })).toThrow(
      "finished",
    );
    expect(w.exchange.account("a").freeMargin).toBe(fixed(100_000));
  });
});

describe("reduce-only", () => {
  function holding(): World {
    const w = pair();
    w.order("b", "sell", 2, 50_000);
    w.order("a", "buy", 2, 50_000, { tif: "ioc" });
    return w;
  }

  it("never trades more than the position", () => {
    const w = holding();
    w.order("b", "buy", 5, 49_900);
    expect(w.order("a", "sell", 3, 49_900, { reduceOnly: true })).toMatchObject(
      {
        status: "cancelled",
        cancelReason: "reduce-only",
        filled: fixed(2),
      },
    );
    expect(sizeOf(w.exchange, "a")).toBe(0n);
  });

  it("shrinks with the position and goes when the position goes", () => {
    const w = holding();
    w.order("a", "sell", 2, 51_000, { clientId: "out", reduceOnly: true });
    w.order("a", "sell", 1, 48_000, {
      clientId: "stop",
      reduceOnly: true,
      trigger: { price: fixed(49_000), kind: "stop" },
    });
    w.order("b", "buy", 1.5, 50_000);
    w.order("a", "sell", 1.5, 50_000, { tif: "ioc" });
    expect(w.exchange.book("BTC").asks).toEqual([
      { price: fixed(51_000), size: fixed("0.5") },
    ]);
    w.order("b", "buy", 0.5, 50_000);
    w.order("a", "sell", 0.5, 50_000, { tif: "ioc" });
    for (const id of ["out", "stop"]) {
      expect(state(w, "a", id)).toMatchObject({
        status: "cancelled",
        cancelReason: "reduce-only",
      });
    }
    expect(w.exchange.book("BTC").asks).toEqual([]);
  });

  it("follows the position when a resting order closes it", () => {
    const w = holding();
    w.order("a", "sell", 2, 50_100);
    w.order("a", "sell", 2, 51_000, { clientId: "out", reduceOnly: true });
    w.order("b", "buy", 1, 50_100, { tif: "ioc" });
    expect(w.exchange.book("BTC").asks[1]?.size).toBe(fixed(1));
    w.order("b", "buy", 1, 50_100, { tif: "ioc" });
    expect(state(w, "a", "out")?.cancelReason).toBe("reduce-only");
  });

  it("ties up no margin", () => {
    const w = holding();
    const free = w.exchange.account("a").freeMargin;
    w.order("a", "sell", 2, 51_000, { reduceOnly: true });
    expect(w.exchange.account("a").freeMargin).toBe(free);
  });
});

describe("triggers", () => {
  it("fires each kind on its own side of the mark", () => {
    const cases = [
      ["buy", "stop", 50_500, 50_499, 50_500],
      ["sell", "take-profit", 50_500, 50_499, 50_500],
      ["sell", "stop", 49_500, 49_501, 49_500],
      ["buy", "take-profit", 49_500, 49_501, 49_500],
    ] as const;
    for (const [side, kind, price, before, at] of cases) {
      const w = pair();
      const limit = side === "buy" ? 48_000 : 52_000;
      const trigger = { price: fixed(price), kind };
      expect(
        w.order("a", side, 1, limit, { clientId: "t", trigger }).status,
      ).toBe("pending-trigger");
      w.mark(before);
      expect(state(w, "a", "t")?.status, `${side} ${kind}`).toBe(
        "pending-trigger",
      );
      expect(
        w.exchange.book("BTC").bids.concat(w.exchange.book("BTC").asks),
      ).toEqual([]);
      w.mark(at);
      expect(state(w, "a", "t")?.status, `${side} ${kind}`).toBe("open");
      // One that would fire at once is a mistake of the caller.
      expect(w.order("a", side, 1, limit, { trigger }).reject).toBe(
        "bad-price",
      );
    }
  });

  it("fires the nearest trigger first and the older of two at one price", () => {
    const w = pair();
    for (const [clientId, price] of [
      ["far", 48_500],
      ["near", 49_500],
      ["later", 49_500],
    ] as const) {
      w.order("a", "sell", 1, 48_000, {
        clientId,
        trigger: { price: fixed(price), kind: "stop" },
      });
    }
    w.order("b", "buy", 3, 48_000);
    w.mark(48_400);
    const fired = w.events
      .filter(
        (event) =>
          event.type === "order" &&
          event.order.status === "filled" &&
          event.account === "a",
      )
      .map((event) =>
        event.type === "order" ? event.order.request.clientId : "",
      );
    expect(fired).toEqual(["near", "later", "far"]);
  });

  it("asks for margin again when it fires", () => {
    const w = pair();
    w.order("a", "buy", 10, 52_000, {
      clientId: "t",
      trigger: { price: fixed(51_000), kind: "stop" },
    });
    w.exchange.withdraw("a", fixed(95_000));
    w.mark(51_000);
    expect(state(w, "a", "t")).toMatchObject({
      status: "cancelled",
      cancelReason: "margin",
    });
  });

  it("waits through a halt and fires at the next mark after it", () => {
    const w = pair();
    w.order("a", "sell", 1, 48_000, {
      clientId: "t",
      trigger: { price: fixed(49_000), kind: "stop" },
    });
    w.exchange.halt("BTC", "test");
    w.mark(48_500);
    w.exchange.resume("BTC");
    expect(state(w, "a", "t")?.status).toBe("pending-trigger");
    w.mark(48_500);
    expect(state(w, "a", "t")?.status).toBe("open");
  });
});

describe("cancels", () => {
  it("cancels by id, by market, and all, and frees the margin", () => {
    const eth = perpMarket("ETH", { sizeDecimals: 4, maxLeverage: 25 });
    const w = world({ markets: [BTC, eth] });
    w.mark(2000, "ETH");
    w.join("a", 100_000);
    w.order("a", "buy", 1, 49_000, { clientId: "one" });
    w.order("a", "buy", 1, 49_000);
    w.order("a", "buy", 1, 1900, { symbol: "ETH" });
    expect(w.exchange.cancel("a", "one").cancelReason).toBe("user");
    expect(w.exchange.cancel("a", "one").status).toBe("cancelled");
    expect(() => w.exchange.cancel("a", "never")).toThrow("no order");
    expect(w.exchange.cancelAll("a", "BTC")).toBe(1);
    expect(w.exchange.cancelAll("a")).toBe(1);
    expect(w.exchange.account("a").freeMargin).toBe(fixed(100_000));
  });

  it("runs the dead man's switch at its time, unless it is moved", () => {
    const w = pair();
    const { clock, exchange } = w;
    const start = clock.now();
    w.order("a", "buy", 1, 49_000, { clientId: "x" });
    expect(() => exchange.scheduleCancel("a", start + 4999)).toThrow("ahead");
    exchange.scheduleCancel("a", start + 5000);
    clock.set(start + 4999);
    exchange.scheduleCancel("a", start + 12_000);
    clock.set(start + 11_999);
    expect(state(w, "a", "x")?.status).toBe("open");
    clock.set(start + 20_000);
    expect(state(w, "a", "x")).toMatchObject({
      status: "cancelled",
      cancelReason: "scheduled",
      // When it was due and not when somebody looked.
      updatedAt: start + 12_000,
    });
  });

  it("allows ten scheduled cancels a day", () => {
    const w = pair();
    const { clock, exchange } = w;
    for (let index = 0; index < 10; index += 1) {
      exchange.scheduleCancel("a", clock.now() + 5000);
      clock.set(clock.now() + 5000);
      exchange.advance();
    }
    expect(() => exchange.scheduleCancel("a", clock.now() + 5000)).toThrow(
      "today",
    );
    clock.set(clock.now() + 86_400_000);
    exchange.scheduleCancel("a", clock.now() + 5000);
  });
});
