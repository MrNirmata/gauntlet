import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { type Fixed, fixed } from "../../src/base/fixed.ts";
import { Prng } from "../../src/base/prng.ts";
import { AgentMarket } from "../../src/venue/agents.ts";
import { EventLog } from "../../src/venue/events.ts";
import { Exchange } from "../../src/venue/exchange.ts";
import { RateLimiter } from "../../src/venue/network.ts";
import { replay } from "../../src/venue/replica.ts";
import { BTC } from "../../src/venue/rules.ts";
import { SimVenue, type SimVenueOptions } from "../../src/venue/sim.ts";
import { stateDigest } from "../../src/venue/state.ts";
import type { OrderRequest, Venue, VenueEvent } from "../../src/venue/types.ts";
import { type World, world } from "./world.ts";

function desk(options: Partial<SimVenueOptions> = {}): {
  w: World;
  venue: SimVenue;
} {
  const w = world();
  w.join("a", 100_000);
  w.join("b", 100_000);
  const venue = new SimVenue({
    exchange: w.exchange,
    account: "a",
    clock: w.clock,
    prng: new Prng(1),
    ...options,
  });
  return { w, venue };
}

function buy(clientId: string, price = 50_000, size = 1): OrderRequest {
  return {
    clientId,
    symbol: "BTC",
    side: "buy",
    size: fixed(size),
    price: fixed(price),
    tif: "gtc",
    reduceOnly: false,
  };
}

// What a promise came to, for code that has to move the clock meanwhile.
function watch<T>(promise: Promise<T>): { value?: T; code?: string } {
  const seen: { value?: T; code?: string } = {};
  promise.then(
    (value) => {
      seen.value = value;
    },
    (error: { code: string }) => {
      seen.code = error.code;
    },
  );
  return seen;
}

const fixedDelay = (ms: number) => ({ floorMs: ms, medianMs: ms, sigma: 0 });

describe("the module", () => {
  it("imports nothing that could reach an exchange or sign for one", () => {
    const directory = new URL("../../src/venue/", import.meta.url);
    const outside = new Set<string>();
    for (const file of readdirSync(directory)) {
      const text = readFileSync(new URL(file, directory), "utf8");
      expect(text, file).not.toMatch(/\bfetch\(|WebSocket|createSign|import\(/);
      for (const [, name] of text.matchAll(/from "([^"]+)"/g)) {
        if (name && !name.startsWith("./"))
          outside.add(name.split("/")[1] === "base" ? "base" : name);
      }
    }
    // node:crypto is there for the digest of the log.
    expect([...outside].sort()).toEqual([
      "../market/types.ts",
      "../text.ts",
      "base",
      "node:crypto",
    ]);
  });
});

describe("simulated venue", () => {
  it("shows one account of a shared exchange, and two of them trade", async () => {
    const { w, venue } = desk();
    const other: Venue = new SimVenue({
      exchange: w.exchange,
      account: "b",
      clock: w.clock,
      prng: new Prng(2),
    });
    const heard: VenueEvent[] = [];
    venue.subscribe((event) => heard.push(event));
    await venue.place(buy("bid"));
    expect(other.openOrders()).toEqual([]);
    expect(other.book("BTC")?.bids).toEqual([
      { price: fixed(50_000), size: fixed(1) },
    ]);
    await other.place({ ...buy("hit"), side: "sell", tif: "ioc" });
    expect(venue.account().positions[0]?.size).toBe(fixed(1));
    expect(other.account().positions[0]?.size).toBe(fixed(-1));
    expect(heard.map((event) => event.type)).toEqual([
      "order",
      "fill",
      "order",
    ]);
    const fill = heard[1];
    expect(fill?.type === "fill" && fill.fill).toMatchObject({
      clientId: "bid",
      side: "buy",
      liquidity: "maker",
      fee: fixed("7.5"),
    });
    expect(venue.book("DOGE")).toBeUndefined();
    expect(venue.markPrice("DOGE")).toBeUndefined();
  });

  it("takes its time in each direction", async () => {
    const { w, venue } = desk({
      latency: {
        order: fixedDelay(40),
        response: fixedDelay(25),
        cancel: fixedDelay(10),
      },
    });
    const placed = watch(venue.place(buy("x")));
    await w.clock.advance(39);
    expect(w.exchange.openOrders("a")).toEqual([]);
    await w.clock.advance(1);
    expect(w.exchange.openOrders("a")).toHaveLength(1);
    expect(placed.value).toBeUndefined();
    await w.clock.advance(25);
    expect(placed.value?.status).toBe("open");
    const cancelled = watch(venue.cancel("x"));
    await w.clock.advance(35);
    expect(cancelled.value?.status).toBe("cancelled");
  });

  it("carries out an order whose answer is lost, and a retry finds it", async () => {
    const { w, venue } = desk({ timeoutMs: 1000 });
    venue.arrangeFault("place", "lose-response");
    const first = watch(venue.place(buy("x")));
    await w.clock.advance(999);
    expect(first).toEqual({});
    await w.clock.advance(1);
    expect(first.code).toBe("timeout");
    expect(venue.order("x")?.status).toBe("open");
    const again = await venue.place(buy("x"));
    expect(again.orderId).toBe(venue.order("x")?.orderId);
    expect(venue.openOrders()).toHaveLength(1);
  });

  it("does not carry out a request that is lost or refused, with the same timeout for the caller", async () => {
    const { w, venue } = desk({ timeoutMs: 1000 });
    venue.arrangeFault("place", "lose-request");
    const lost = watch(venue.place(buy("x")));
    await w.clock.advance(1000);
    expect(lost.code).toBe("timeout");
    expect(venue.order("x")).toBeUndefined();
    venue.arrangeFault("place", "refuse");
    await expect(venue.place(buy("x"))).rejects.toMatchObject({
      code: "unavailable",
      retryable: true,
    });
    expect(venue.order("x")).toBeUndefined();
    expect((await venue.place(buy("x"))).status).toBe("open");
  });

  it("times out on an answer that is too slow, and the order arrives after that", async () => {
    const { w, venue } = desk({
      timeoutMs: 100,
      latency: { order: fixedDelay(300) },
    });
    const slow = watch(venue.place(buy("x")));
    await w.clock.advance(100);
    expect(slow.code).toBe("timeout");
    expect(venue.order("x")).toBeUndefined();
    await w.clock.advance(200);
    expect(venue.order("x")?.status).toBe("open");
  });

  it("goes down in part: orders fail while cancels and reads work", async () => {
    const start = 1_735_689_600_000;
    const { w, venue } = desk({
      faults: {
        windows: [
          {
            kind: "outage",
            operations: ["place"],
            from: start + 1000,
            to: start + 2000,
          },
          {
            kind: "outage",
            operations: ["read"],
            from: start + 3000,
            to: start + 4000,
          },
        ],
      },
    });
    await venue.place(buy("x"));
    await w.clock.advance(1000);
    await expect(venue.place(buy("y"))).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(venue.openOrders()).toHaveLength(1);
    expect((await venue.cancel("x")).status).toBe("cancelled");
    await w.clock.advance(1000);
    expect((await venue.place(buy("y"))).status).toBe("open");
    await w.clock.advance(1000);
    expect(() => venue.account()).toThrow("cannot be read");
    expect(venue.book("BTC")?.bids).toHaveLength(1);
  });

  it("keeps showing the old book with its old time while data is stale", async () => {
    const start = 1_735_689_600_000;
    const { w, venue } = desk({
      faults: {
        windows: [{ kind: "stale-data", from: start + 1000, to: start + 5000 }],
      },
    });
    await venue.place(buy("x", 49_000));
    expect(venue.book("BTC")?.t).toBeLessThanOrEqual(start);
    await w.clock.advance(800);
    w.order("b", "buy", 1, 49_100);
    expect(venue.book("BTC")?.bids[0]?.price).toBe(fixed(49_100));
    await w.clock.advance(1200);
    w.order("b", "buy", 1, 49_200);
    w.mark(49_500);
    const stale = venue.book("BTC");
    expect(stale?.bids[0]?.price).toBe(fixed(49_100));
    expect(stale?.t).toBeLessThan(start + 1000);
    expect(venue.markPrice("BTC")).toBe(fixed(50_000));
    await w.clock.advance(3000);
    expect(venue.book("BTC")?.bids[0]?.price).toBe(fixed(49_200));
    expect(venue.markPrice("BTC")).toBe(fixed(49_500));
  });

  it("shows market data and tells events as late as the delay says", async () => {
    const { w, venue } = desk({ latency: { data: fixedDelay(300) } });
    const heard: number[] = [];
    venue.subscribe(() => heard.push(w.clock.now()));
    await w.clock.advance(1000);
    venue.book("BTC");
    const placedAt = w.clock.now();
    await venue.place(buy("x", 49_000));
    await w.clock.advance(299);
    expect(venue.book("BTC")?.bids).toEqual([]);
    expect(heard).toEqual([]);
    await w.clock.advance(1);
    expect(heard).toEqual([placedAt + 300]);
    await w.clock.advance(500);
    expect(venue.book("BTC")?.bids).toHaveLength(1);
  });

  it("gives everyone all events in one order, also when a listener trades or throws", () => {
    const { w } = desk();
    const heard: number[] = [];
    let answered = false;
    w.exchange.onEvent((event) => {
      if (event.type !== "trade" || answered) return;
      answered = true;
      w.order("b", "sell", 1, 50_100);
      throw new Error("a listener failed");
    });
    w.exchange.onEvent((event) => heard.push(event.seq));
    w.order("a", "buy", 1, 50_000);
    expect(() => w.order("b", "sell", 1, 50_000)).toThrow("a listener failed");
    expect(w.exchange.openOrders("b")).toHaveLength(1);
    const first = heard[0] as number;
    expect(heard).toEqual(heard.map((_, index) => first + index));
    expect(heard).toHaveLength(6);
  });

  it("says that a market is halted, to the order and to the listener", async () => {
    const { w, venue } = desk();
    const heard: VenueEvent[] = [];
    venue.subscribe((event) => heard.push(event));
    w.exchange.halt("BTC", "maintenance");
    expect(heard[0]).toMatchObject({
      type: "halt",
      reason: "BTC: maintenance",
    });
    expect(await venue.place(buy("x"))).toMatchObject({
      status: "rejected",
      reject: "halted",
    });
  });

  it("limits requests by the minute and by what the account has traded", async () => {
    const { w, venue } = desk({
      limits: { requestsPerMinute: 3, addressBudget: 100 },
    });
    for (const id of ["1", "2", "3"]) await venue.place(buy(id, 40_000));
    await expect(venue.place(buy("4"))).rejects.toMatchObject({
      code: "limit-exceeded",
      retryable: true,
      details: { retryAfterMs: 60_000 },
    });
    expect(venue.order("4")).toBeUndefined();
    await w.clock.advance(60_000);
    expect((await venue.place(buy("4", 40_000))).status).toBe("open");

    let traded = 0;
    const limiter = new RateLimiter(
      { requestsPerMinute: 1000, addressBudget: 2 },
      () => traded,
    );
    limiter.take("place", 0);
    limiter.take("place", 0);
    // Over budget: one more, and then one every ten seconds.
    limiter.take("place", 0);
    expect(() => limiter.take("place", 9999)).toThrow("too many");
    limiter.take("place", 10_000);
    traded = 10;
    limiter.take("place", 10_001);
    // Cancels have twice the budget of their own.
    for (let index = 0; index < 24; index += 1) limiter.take("cancel", 10_001);
  });

  it("refuses fault rates that are no chances", () => {
    expect(() =>
      desk({ faults: { rates: { refuse: 0.7, "lose-request": 0.7 } } }),
    ).toThrow("chances");
    expect(() => desk({ account: "nobody" })).toThrow("no account");
  });
});

// Two desks with random delays and faults in a market of agents.
async function session(seed: string): Promise<{
  log: EventLog;
  exchange: Exchange;
  codes: string[];
}> {
  const clock = new VirtualClock(1_735_689_600_000);
  const log = new EventLog(1_000_000);
  const exchange = new Exchange({
    clock,
    markets: [BTC],
    pricing: "internal",
    insuranceFund: fixed(1000),
    onEvent: log.append,
  });
  const prng = new Prng(seed);
  const market = new AgentMarket({
    exchange,
    clock,
    prng: prng.fork("market"),
    symbol: "BTC",
    startPrice: 60_000,
    dailyVolatility: 0.2,
  });
  const stop = new AbortController();
  const codes: string[] = [];
  const work = async (id: string): Promise<void> => {
    exchange.openAccount(id);
    exchange.deposit(id, fixed(5000));
    const own = prng.fork(id);
    const venue = new SimVenue({
      exchange,
      account: id,
      clock,
      prng: own.fork("network"),
      latency: {
        order: { floorMs: 20, medianMs: 60, sigma: 0.8 },
        cancel: { floorMs: 20, medianMs: 60, sigma: 0.8 },
        response: { floorMs: 20, medianMs: 40, sigma: 0.5 },
        data: { floorMs: 10, medianMs: 80, sigma: 0.5 },
      },
      faults: {
        rates: { "lose-request": 0.05, "lose-response": 0.05, refuse: 0.05 },
      },
      timeoutMs: 400,
    });
    for (let index = 0; !stop.signal.aborted; index += 1) {
      await clock.sleep(own.int(2000));
      const mark = venue.markPrice("BTC");
      if (mark === undefined) continue;
      const price =
        BigInt(Math.round(Number(mark) / 1e8 + own.normal(0, 40))) *
        100_000_000n;
      try {
        const order = await venue.place({
          ...buy(`d${index}`),
          side: own.chance(0.5) ? "buy" : "sell",
          size: fixed((1 + own.int(500)) / 10_000),
          price: price as Fixed,
        });
        codes.push(order.status);
        if (own.chance(0.3)) await venue.cancelAll();
      } catch (error) {
        codes.push((error as { code: string }).code);
      }
    }
  };
  const running = [market.live(stop.signal), work("one"), work("two")];
  await clock.advance(240_000);
  stop.abort();
  await clock.advance(10_000);
  await Promise.all(running);
  return { log, exchange, codes };
}

describe("a session of several agents", () => {
  it("writes the same bytes for the same seed, and others for another", async () => {
    const [first, second, other] = [
      await session("s"),
      await session("s"),
      await session("t"),
    ];
    expect(first.codes).toContain("timeout");
    expect(first.codes).toContain("unavailable");
    expect(first.codes).toContain("filled");
    expect(first.log.count).toBeGreaterThan(1000);
    expect(second.log.lines).toEqual(first.log.lines);
    expect(second.log.digest()).toBe(first.log.digest());
    expect(stateDigest(second.exchange.snapshot())).toBe(
      stateDigest(first.exchange.snapshot()),
    );
    expect(other.log.digest()).not.toBe(first.log.digest());
  });

  it("can be rebuilt from its log, and not from a log with a line missing or changed", async () => {
    const { log, exchange } = await session("replay");
    expect(log.complete).toBe(true);
    const copy = replay([BTC], log.lines);
    expect(copy.snapshot()).toEqual(exchange.snapshot());
    expect(copy.audit()).toEqual(exchange.audit());

    const at = log.lines.findIndex((line) => line.includes('"type":"trade"'));
    const missing = log.lines.filter((_, index) => index !== at);
    expect(() => replay([BTC], missing)).toThrow("missing");
    const closing = log.lines.findIndex((line) =>
      /"realized":"-?[1-9]/.test(line),
    );
    expect(closing).not.toBe(-1);
    const changed = log.lines.map((line, index) =>
      index === closing
        ? line.replace(/"realized":"(-?)(?=[1-9])/, (match) => `${match}1`)
        : line,
    );
    expect(() => replay([BTC], changed)).toThrow("realized");
    expect(() => replay([BTC], ["{}"])).toThrow("not an exchange event");
  });

  it("hashes past its bound and says that lines are missing", () => {
    const log = new EventLog(1);
    log.append({ type: "resume", symbol: "BTC", seq: 1, t: 0 });
    const before = log.digest();
    log.append({ type: "resume", symbol: "BTC", seq: 2, t: 0 });
    expect(log.complete).toBe(false);
    expect([log.count, log.lines.length]).toEqual([2, 1]);
    expect(log.digest()).not.toBe(before);
  });
});
