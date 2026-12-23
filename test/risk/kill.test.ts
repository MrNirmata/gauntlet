import { describe, expect, it } from "vitest";
import { fixed } from "../../src/base/fixed.ts";
import type { Gate } from "../../src/risk/gate.ts";
import { config, DAY, type Desk, desk, failed, pass, START } from "./desk.ts";

async function refusal(d: Desk, gate: Gate = d.gate): Promise<string> {
  const error = await pass(
    d.clock,
    gate.release("ann").then(
      () => "",
      (caught: unknown) => (caught as Error).message,
    ),
  );
  return error;
}

// Keeps the market quoted while time passes, as a real one is.
async function live(d: Desk, ms: number, step = 1000): Promise<void> {
  for (let passed = 0; passed < ms; passed += step) {
    await d.clock.advance(step);
    d.price("BTC", 50_000);
    await d.gate.tick();
  }
}

describe("the kill switch", () => {
  it("cancels what is open, refuses what comes, and leaves positions by default", async () => {
    const d = await desk();
    await pass(d.clock, d.gate.submit(d.order()));
    for (const price of [49_000, 48_900, 48_800]) {
      await pass(
        d.clock,
        d.gate.submit(d.order({ tif: "gtc", price: fixed(price) })),
      );
    }
    await pass(d.clock, d.gate.kill("odd quotes", "bob"));
    expect(d.gate.killState()).toEqual({
      engaged: true,
      reason: "odd quotes",
      by: "bob",
      at: START,
    });
    expect(d.venue.openOrders()).toEqual([]);
    expect(d.venue.account().positions).toHaveLength(1);
    expect(failed(d.gate.check(d.order()))).toEqual(["kill-switch"]);
    const reducing = d.order({
      side: "sell",
      reduceOnly: true,
      price: fixed(49_900),
    });
    expect(failed(d.gate.check(reducing))).toEqual(["kill-switch"]);
  });

  it("stays engaged for a gate that opens on the same journal", async () => {
    const d = await desk();
    await pass(d.clock, d.gate.kill("odd quotes", "bob"));
    const again = await d.restart();
    expect(again.killState()).toEqual(d.gate.killState());
    expect(failed(again.check(d.order()))).toEqual(["kill-switch"]);
    await again.release("ann");
    const third = await d.restart();
    expect(third.killState()).toEqual({ engaged: false });
  });

  it("is released by a named person only", async () => {
    const d = await desk();
    await pass(d.clock, d.gate.kill("odd quotes", "bob"));
    for (const name of ["", " ", "risk", "RISK", "R i s k", "\n", "a\u0000"]) {
      await expect(
        d.gate.release(name),
        JSON.stringify(name),
      ).rejects.toThrow();
    }
    expect(d.gate.killState().engaged).toBe(true);
    await d.gate.release("ann");
    expect(d.gate.check(d.order()).approved).toBe(true);
    expect((await d.records("release"))[0]?.data).toMatchObject({ by: "ann" });
  });

  it("stops an order that was approved and not sent yet", async () => {
    const d = await desk();
    const racing = d.gate.submit(d.order());
    const killed = d.gate.kill("now", "bob");
    const { decision, order } = await pass(d.clock, racing);
    await pass(d.clock, killed);
    expect(order).toBeUndefined();
    expect(failed(decision)).toEqual(["kill-switch"]);
    expect(d.venue.account().positions).toEqual([]);
    expect((await d.records("order-ended"))[0]?.data).toMatchObject({
      ending: "withheld",
    });
  });

  it("cancels an order that arrives after the switch was engaged", async () => {
    const slow = { floorMs: 2000, medianMs: 2001, sigma: 0 };
    const d = await desk({ venue: { latency: { order: slow } } });
    const late = d.gate.submit(d.order({ tif: "gtc", price: fixed(49_000) }));
    await d.clock.advance(500);
    const killed = d.gate.kill("now", "bob");
    await d.clock.advance(100);
    expect(d.venue.openOrders()).toEqual([]);
    expect(await refusal(d)).toContain("not confirmed cancelled: o1");
    await d.clock.advance(20_000);
    await Promise.all([late, killed]);
    expect(d.venue.order("o1")?.status).toBe("cancelled");
    expect(await refusal(d)).toBe("");
  });

  it("keeps cancelling until the venue has done it, and says what is left", async () => {
    const d = await desk({
      venue: {
        faults: {
          windows: [
            {
              kind: "outage",
              operations: ["cancel"],
              from: START + 1000,
              to: START + 60_000,
            },
          ],
        },
      },
    });
    await pass(
      d.clock,
      d.gate.submit(d.order({ tif: "gtc", price: fixed(49_000) })),
    );
    await d.clock.advance(1500);
    await pass(d.clock, d.gate.kill("now", "bob"));
    expect(d.venue.openOrders()).toHaveLength(1);
    const first = (await d.records("wind-down")).at(-1)?.data;
    expect(first).toMatchObject({ done: false, openOrders: ["o1"] });
    expect(first).toHaveProperty("problem");
    expect(await refusal(d)).toContain("o1");
    await d.clock.advance(120_000);
    expect(d.venue.openOrders()).toEqual([]);
    expect((await d.records("wind-down")).at(-1)?.data).toEqual({
      done: true,
      openOrders: [],
      holdings: {},
    });
  });

  it("goes on cancelling after a restart in the middle of it", async () => {
    const d = await desk({
      venue: {
        faults: {
          windows: [
            {
              kind: "outage",
              operations: ["cancel"],
              from: START,
              to: START + 30_000,
            },
          ],
        },
      },
    });
    await pass(
      d.clock,
      d.gate.submit(d.order({ tif: "gtc", price: fixed(49_000) })),
    );
    await pass(d.clock, d.gate.kill("now", "bob"));
    await d.gate.close();
    await d.clock.advance(40_000);
    expect(d.venue.openOrders()).toHaveLength(1);
    await d.restart();
    await d.clock.advance(10_000);
    expect(d.venue.openOrders()).toEqual([]);
  });
});

describe("flattening", () => {
  it("closes a long and a short in parts that respect the limit on one order", async () => {
    const d = await desk({
      config: config(
        { maxOrderNotional: fixed(3000) },
        { flattenOnKill: true },
      ),
    });
    for (let count = 0; count < 3; count += 1) {
      await pass(d.clock, d.gate.submit(d.order({ size: fixed("0.05") })));
      const short = d.order({
        symbol: "ETH",
        side: "sell",
        size: fixed(1),
        price: fixed(2490),
      });
      await pass(d.clock, d.gate.submit(short));
    }
    expect(d.venue.account().positions).toHaveLength(2);
    await pass(d.clock, d.gate.kill("now", "bob"));
    for (let count = 0; count < 20; count += 1) {
      await d.clock.advance(1000);
    }
    expect(d.venue.account().positions).toEqual([]);
    const sent = (await d.records("decision"))
      .map((item) => item.data as { inputs: { origin: string }; order: object })
      .filter((item) => item.inputs.origin === "flatten");
    expect(sent.length).toBeGreaterThanOrEqual(6);
    for (const { order } of sent) {
      expect(order).toMatchObject({ reduceOnly: true, tif: "ioc" });
    }
  });

  it("waits for somebody to trade with, and never leaves the declared distance", async () => {
    const d = await desk({ config: config({}, { flattenOnKill: true }) });
    await pass(d.clock, d.gate.submit(d.order({ size: fixed("0.1") })));
    d.exchange.cancelAll("maker", "BTC");
    // The best bid is 10% below the mark, and the policy says 2%.
    d.exchange.place("maker", {
      clientId: "low",
      symbol: "BTC",
      side: "buy",
      size: fixed(10),
      price: fixed(45_000),
      tif: "gtc",
      reduceOnly: false,
    });
    await pass(d.clock, d.gate.kill("now", "bob"));
    await d.clock.advance(60_000);
    expect(d.venue.account().positions).toHaveLength(1);
    expect((await d.records("wind-down")).at(-1)?.data).toMatchObject({
      done: false,
      holdings: { BTC: "0.1" },
      problem: "BTC: nobody to trade with inside the collar",
    });
    d.price("BTC", 50_000);
    await d.clock.advance(60_000);
    expect(d.venue.account().positions).toEqual([]);
  });

  it("is refused while the switch is released", async () => {
    const d = await desk();
    await expect(d.gate.flatten("bob")).rejects.toMatchObject({
      code: "denied",
    });
  });
});

describe("what engages the switch by itself", () => {
  it("is a drawdown, at the limit and not before", async () => {
    const d = await desk({
      config: config({ maxDailyLoss: fixed(50_000), maxDrawdown: 0.01 }),
    });
    await pass(
      d.clock,
      d.gate.submit(d.order({ size: fixed("0.1"), price: fixed(50_010) })),
    );
    // Bought at 50,010 with a fee of 2.25: 1,000 is gone at 40,032.5.
    d.price("BTC", 40_033);
    await d.gate.tick();
    expect(d.gate.killState().engaged).toBe(false);
    d.price("BTC", 40_032);
    await d.gate.tick();
    expect(d.gate.status().kill).toMatchObject({
      engaged: true,
      by: "risk",
      causes: ["drawdown"],
    });
    expect(await refusal(d)).toContain("below its peak 100000");
    // Not for one person alone, and not for one under two names.
    await expect(d.gate.acceptDrawdown("ann", "Ann ")).rejects.toThrow();
    await d.gate.acceptDrawdown("ann", "bob");
    expect(await refusal(d)).toBe("");
    const { curve } = d.gate.status();
    expect(curve.peak).toBe(curve.equity);
    expect((await d.records("peak-reset"))[0]?.data).toMatchObject({
      by: "ann",
      approvedBy: "bob",
    });
  });

  it("is the loss of a day, which holds until midnight UTC", async () => {
    const d = await desk({ config: config({ maxDailyLoss: fixed(500) }) });
    await pass(d.clock, d.gate.submit(d.order({ size: fixed("0.1") })));
    d.price("BTC", 45_000);
    await d.gate.tick();
    expect(d.gate.status().kill.causes).toEqual(["daily-loss"]);
    expect(await refusal(d)).toContain("lost since 00:00 UTC");
    await d.clock.advance(DAY / 2 - 2000);
    d.price("BTC", 45_000);
    expect(await refusal(d)).toContain("lost since 00:00 UTC");
    await d.clock.advance(2000);
    d.price("BTC", 45_000);
    expect(await refusal(d)).toBe("");
  });

  it("is market data that stays old while something is held", async () => {
    const d = await desk({
      venue: {
        faults: {
          windows: [
            { kind: "stale-data", from: START + 5000, to: START + 200_000 },
          ],
        },
      },
    });
    await d.clock.advance(1000);
    await pass(d.clock, d.gate.submit(d.order()));
    const tick = async (until: number) => {
      while (d.clock.now() < START + until) {
        await d.clock.advance(1000);
        d.price("BTC", 50_000);
        await d.gate.tick();
      }
    };
    await tick(55_000);
    expect(d.gate.killState().engaged).toBe(false);
    await tick(70_000);
    expect(d.gate.status().kill.causes).toEqual(["stale-data"]);
    expect(await refusal(d)).toContain("no fresh price of BTC");
    await tick(205_000);
    expect(await refusal(d)).toBe("");
  });

  it.each([
    ["from the future", () => START + DAY],
    ["always late, and never the same", (now: number) => now - 10_000],
  ])("is market data that is %s", async (_name, timeOf) => {
    const d = await desk();
    await pass(d.clock, d.gate.submit(d.order()));
    let wrong = true;
    const read = d.venue.book.bind(d.venue);
    d.venue.book = (symbol) => {
      const book = read(symbol);
      return book && wrong ? { ...book, t: timeOf(d.clock.now()) } : book;
    };
    const tick = async (count: number) => {
      for (let index = 0; index < count; index += 1) {
        await d.clock.advance(1000);
        d.price("BTC", 50_000);
        await d.gate.tick();
      }
    };
    await tick(45);
    expect(d.gate.killState().engaged).toBe(false);
    await tick(20);
    expect(d.gate.status().kill.causes).toEqual(["stale-data"]);
    expect(await refusal(d)).toContain("no fresh price of BTC");
    wrong = false;
    await tick(1);
    expect(await refusal(d)).toBe("");
  });

  it("is not a book from this very millisecond", async () => {
    const d = await desk();
    await pass(d.clock, d.gate.submit(d.order()));
    for (let index = 0; index < 100; index += 1) {
      await d.clock.advance(1000);
      d.price("BTC", 50_000);
      expect(d.venue.book("BTC")?.t).toBe(d.clock.now());
      await d.gate.tick();
    }
    expect(d.gate.killState().engaged).toBe(false);
  });

  it("is an account that cannot be read, only while something is held", async () => {
    const windows = [
      {
        kind: "outage",
        operations: ["read"],
        from: START + 1000,
        to: START + 100_000,
      },
    ] as const;
    const settings = config({}, { maxVenueErrors: 1000 });
    const flat = await desk({
      config: settings,
      venue: { faults: { windows } },
    });
    await live(flat, 90_000);
    expect(flat.gate.killState().engaged).toBe(false);
    const d = await desk({ config: settings, venue: { faults: { windows } } });
    await pass(d.clock, d.gate.submit(d.order()));
    await live(d, 59_000);
    expect(d.gate.killState().engaged).toBe(false);
    await live(d, 5000);
    expect(d.gate.killState().reason).toContain("the account cannot be read");
  });

  it("is a venue that keeps failing", async () => {
    const d = await desk();
    for (let count = 0; count < 5; count += 1) {
      expect(d.gate.killState().engaged).toBe(false);
      d.venue.arrangeFault("place", "refuse");
      await pass(d.clock, d.gate.submit(d.order({ size: fixed("0.001") })));
    }
    expect(d.gate.status().kill.causes).toEqual(["venue-errors"]);
    expect(await refusal(d)).toContain("5 venue calls failed");
    await live(d, 61_000);
    expect(await refusal(d)).toBe("");
  });

  it("is a liquidation", async () => {
    const d = await desk({
      deposit: 1100,
      config: config({
        maxLeverage: 8,
        maxVar: 1,
        minLiquidationDistance: 0.01,
        maxDailyLoss: fixed(100_000),
        maxDrawdown: 0.999,
      }),
    });
    const { order } = await pass(
      d.clock,
      d.gate.submit(d.order({ size: fixed("0.08") })),
    );
    expect(order?.status).toBe("filled");
    d.price("BTC", 36_000);
    await d.gate.tick();
    expect(d.gate.status().kill.causes).toContain("liquidation");
  });

  it("is an order that nobody here approved, at once", async () => {
    const d = await desk();
    await d.venue.place(d.order({ tif: "gtc", price: fixed(49_000) }));
    const { decision } = await pass(d.clock, d.gate.submit(d.order()));
    expect(failed(decision)).toEqual(["kill-switch", "reconciliation"]);
    expect(d.gate.killState().reason).toContain("unknown-order o1");
    await d.clock.advance(5000);
    expect(d.venue.openOrders()).toEqual([]);
  });
});

it("adds a cause that comes while it is engaged, and needs all of them gone", async () => {
  const d = await desk({ config: config({ maxDailyLoss: fixed(500) }) });
  await pass(d.clock, d.gate.submit(d.order({ size: fixed("0.1") })));
  await pass(d.clock, d.gate.kill("lunch", "bob"));
  d.price("BTC", 45_000);
  await d.gate.tick();
  expect(d.gate.status().kill).toMatchObject({
    reason: "lunch",
    causes: ["person", "daily-loss"],
  });
  expect(await refusal(d)).toContain("lost since");
});
