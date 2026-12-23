import { describe, expect, it } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { type Fixed, fixed } from "../../src/base/fixed.ts";
import { Prng } from "../../src/base/prng.ts";
import { readLedger } from "../../src/desk/attribution.ts";
import { subjectOf } from "../../src/desk/config.ts";
import type { Desk } from "../../src/desk/desk.ts";
import { encodeDeskEvent } from "../../src/desk/events.ts";
import { BarHistory } from "../../src/desk/history.ts";
import { catchUp } from "../../src/desk/live.ts";
import { reportOf } from "../../src/desk/report.ts";
import { restoreAccount } from "../../src/desk/restore.ts";
import { runDesk } from "../../src/desk/run.ts";
import { bookOf } from "../../src/desk/state.ts";
import { type Journal, memoryJournal } from "../../src/journal/index.ts";
import {
  HOUR_MS,
  HyperliquidInfo,
  MarketStream,
} from "../../src/market/index.ts";
import type { StrategySource } from "../../src/research/index.ts";
import {
  PaperVenue,
  perpMarket,
  type SimVenue,
} from "../../src/venue/index.ts";
import { FakeExchange, RATE, recorded } from "./fake-exchange.ts";
import { deskEvents, EXPECTATION, limits } from "./support.ts";
import { SCRIPTED, START, scripted } from "./world.ts";

const MINUTE = 60_000;

// One process after another on the same journal, against a live market.
class Street {
  readonly clock = new VirtualClock(START + 20_000);
  readonly exchange = new FakeExchange(this.clock);
  readonly journal: Journal = memoryJournal({ clock: this.clock, id: "live" });
  #seed = 1;

  // The stage a person gave it.
  async at(stage: "shadow" | "paper"): Promise<this> {
    await this.journal.append([
      encodeDeskEvent("desk:test", {
        type: "stage",
        t: this.clock.now(),
        from: "research",
        to: stage,
        cause: "person",
        by: "ann",
        reason: "for the test",
        subject: subjectOf(SCRIPTED),
        expectation: EXPECTATION,
      }),
    ]);
    return this;
  }

  start(source: StrategySource) {
    const { clock, exchange, journal } = this;
    this.#seed += 1;
    const prng = new Prng(this.#seed);
    const stop = new AbortController();
    const opened: Desk[] = [];
    const state = { done: false, error: undefined as unknown };
    const work = runDesk({
      info: new HyperliquidInfo({ fetch: exchange.fetch, clock, prng }),
      stream: new MarketStream({ WebSocket: exchange.WebSocket, clock, prng }),
      clock,
      prng,
      journal,
      limits: limits(),
      history: new BarHistory(recorded()),
      by: "ann",
      capital: fixed(100_000),
      signal: stop.signal,
      config: SCRIPTED,
      source,
      onOpen: (desk) => opened.push(desk),
    }).then(
      () => {
        state.done = true;
      },
      (error: unknown) => {
        state.done = true;
        state.error = error;
      },
    );
    return {
      state,
      get desk(): Desk {
        const [desk] = opened;
        if (desk === undefined) throw new Error("it did not open");
        return desk;
      },
      stop: async () => {
        stop.abort();
        await this.pass(2000);
        await work;
        if (state.error !== undefined) throw state.error;
      },
    };
  }

  async pass(ms: number): Promise<void> {
    const until = this.clock.now() + ms;
    while (this.clock.now() < until) {
      this.exchange.tick();
      await this.clock.advance(Math.min(500, until - this.clock.now()));
    }
  }

  async held(): Promise<Record<string, string>> {
    const { positions } = await readLedger(this.journal, "risk:test");
    return Object.fromEntries([...positions].map(([k, v]) => [k, String(v)]));
  }
}

describe("a desk on live quotes", () => {
  it("trades on the bar that just closed, and then on the next one", async () => {
    const street = await new Street().at("paper");
    const run = street.start(
      scripted({ 4: { AAA: 0.1 }, 5: { AAA: 0.1, BBB: -0.1 } }),
    );
    await street.pass(MINUTE);
    expect(await street.held()).toEqual({ AAA: String(fixed(100)) });
    await street.pass(HOUR_MS);
    const held = await street.held();
    expect(Object.keys(held)).toEqual(["AAA", "BBB"]);
    const bars = await deskEvents(street.journal, "bar");
    expect(bars.map((bar) => [bar.index, bar.missed])).toEqual([
      [4, 0],
      [5, 0],
    ]);
    // The candle is asked for when it is final, some seconds after the hour.
    const lag = (bars[1]?.t ?? 0) - (bars[1]?.bar ?? 0);
    expect(lag).toBeGreaterThanOrEqual(12_000);
    expect(lag).toBeLessThan(40_000);
    await run.stop();
    // Funding of the hour that began, on what was held then.
    const { result } = await readLedger(street.journal, "risk:test");
    expect(result?.parts.funding).toBe(fixed(-100 * 100 * RATE));
    expect(result?.unexplained).toBe(0n);
    // Nothing was asked but what can be read by anybody.
    expect(new Set(street.exchange.asked)).toEqual(
      new Set(["metaAndAssetCtxs", "candleSnapshot", "fundingHistory"]),
    );
  });

  it("does not trade while the feed is silent, and writes the gap down", async () => {
    const street = await new Street().at("paper");
    const run = street.start(
      scripted({ 4: {}, 5: { AAA: 0.1 }, 6: { AAA: 0.1 } }),
    );
    await street.pass(50 * MINUTE);
    street.exchange.quotes = false;
    await street.pass(25 * MINUTE);
    // The bar closed, its candle was read, and there is nothing to trade on.
    expect((await deskEvents(street.journal, "bar")).length).toBe(1);
    expect(await street.held()).toEqual({});
    street.exchange.quotes = true;
    await street.pass(MINUTE);
    expect((await deskEvents(street.journal, "bar")).at(-1)).toMatchObject({
      index: 5,
      action: "paper",
    });
    expect(await street.held()).toEqual({ AAA: String(fixed(100)) });
    const feed = await deskEvents(street.journal, "feed");
    expect(feed.map((item) => item.event)).toContain("book AAA silent");
    await run.stop();
  });

  it("does not act on the bars it missed when the connection comes back", async () => {
    const street = await new Street().at("paper");
    const run = street.start(
      scripted({
        4: {},
        5: { AAA: 0.1 },
        6: { BBB: 0.1 },
        7: { AAA: -0.1 },
      }),
    );
    await street.pass(50 * MINUTE);
    street.exchange.online = false;
    street.exchange.hangUp();
    await street.pass(2 * HOUR_MS + 11 * MINUTE);
    street.exchange.online = true;
    await street.pass(4 * MINUTE);
    const bars = await deskEvents(street.journal, "bar");
    expect(bars.map((bar) => [bar.index, bar.missed, bar.action])).toEqual([
      [4, 0, "paper"],
      [7, 2, "paper"],
    ]);
    expect(await street.held()).toEqual({ AAA: String(fixed(-100)) });
    const feed = await deskEvents(street.journal, "feed");
    expect(feed.map((item) => item.event)).toContain("book AAA gap");
    await run.stop();
  });

  it("goes on after a restart with the account it had", async () => {
    const street = await new Street().at("paper");
    const source = scripted({
      4: { AAA: 0.1, BBB: -0.08 },
      5: { AAA: 0.1, BBB: -0.08 },
    });
    const first = street.start(source);
    await street.pass(5 * MINUTE);
    await first.stop();
    const before = await readLedger(street.journal, "risk:test");
    const held = await street.held();
    expect(Object.keys(held).length).toBe(2);
    // The price moves while nobody is there.
    street.exchange.prices.AAA = 103.4;
    await street.clock.advance(20 * MINUTE);
    const second = street.start(source);
    await street.pass(5 * MINUTE);
    expect(second.desk.status().unanswered).toEqual([]);
    expect(second.desk.stage).toBe("paper");
    await second.stop();
    const after = await readLedger(street.journal, "risk:test");
    expect(await street.held()).toEqual(held);
    expect(after.cash).toBe(before.cash);
    const { account, differences } = await reportOf(street.journal, "test");
    expect(account?.unexplained).toBe(0n);
    expect(differences).toEqual([]);
    // 100 units, 3.4 each.
    const moved = (account?.bySymbol.get("AAA")?.price ?? 0n) as Fixed;
    expect(moved).toBe(fixed(340));
  });

  it("ends with an error when the exchange does not list a symbol", async () => {
    const street = await new Street().at("paper");
    delete street.exchange.prices.BBB;
    const run = street.start(scripted({}));
    await street.pass(MINUTE);
    expect(run.state.done).toBe(true);
    await expect(run.stop()).rejects.toThrow(/no BBB/);
  });

  it("does not start on quotes that are off by the clock", async () => {
    const street = await new Street().at("paper");
    street.exchange.quotes = false;
    const run = street.start(scripted({ 4: { AAA: 0.1 } }));
    await street.pass(2 * MINUTE);
    await expect(run.stop()).rejects.toThrow(/clock of this machine/);
    expect(street.journal.version("risk:test")).toBe(0);
  });
});

describe("catching up", () => {
  function reader() {
    const clock = new VirtualClock(START + 20_000);
    const exchange = new FakeExchange(clock);
    const history = new BarHistory(recorded());
    const info = new HyperliquidInfo({
      fetch: exchange.fetch,
      clock,
      prng: new Prng(1),
    });
    const { signal } = new AbortController();
    const go = () => catchUp({ info, history, clock, signal });
    return { clock, exchange, history, go };
  }

  it("asks for nothing before a bar can be final", async () => {
    const { clock, exchange, go } = reader();
    await clock.advanceTo(START + HOUR_MS + 11_000);
    expect(await go()).toBe(0);
    expect(exchange.asked).toEqual([]);
    await clock.advanceTo(START + HOUR_MS + 13_000);
    expect(await go()).toBe(1);
  });

  it("holds a bar back until its funding is there, and not for ever", async () => {
    const { clock, exchange, history, go } = reader();
    exchange.unpaid.add(START + 2 * HOUR_MS);
    await clock.advanceTo(START + 2 * HOUR_MS + 13_000);
    expect(await go()).toBe(1);
    expect(history.end).toBe(START + HOUR_MS);
    expect(await go()).toBe(0);
    await clock.advanceTo(START + 2 * HOUR_MS + 5 * MINUTE);
    expect(await go()).toBe(1);
    expect(history.paid("AAA", START, history.end)).toBeCloseTo(RATE, 12);
    // It comes late, with the next bar, and nothing is left out.
    exchange.unpaid.clear();
    await clock.advanceTo(START + 3 * HOUR_MS + 13_000);
    expect(await go()).toBe(1);
    expect(history.length).toBe(8);
    expect(history.paid("AAA", START, history.end)).toBeCloseTo(3 * RATE, 12);
  });

  it("refuses a history that ends too long ago", async () => {
    const { clock, go } = reader();
    await clock.advanceTo(START + 5002 * HOUR_MS);
    await expect(go()).rejects.toThrow(/5000/);
  });
});

describe("a restored account", () => {
  it("has the positions and the cash of the books to the last unit", () => {
    for (let seed = 1; seed <= 200; seed += 1) {
      const prng = new Prng(seed);
      const clock = new VirtualClock(START);
      const symbols = ["AAA", "BBB", "CCC"];
      const decimals = symbols.map(() => prng.int(5));
      const venue = new PaperVenue({
        clock,
        prng: prng.fork("venue"),
        markets: symbols.map((symbol, at) =>
          perpMarket(symbol, {
            sizeDecimals: decimals[at] as number,
            maxLeverage: 20,
          }),
        ),
        deposit: fixed(100_000),
        maxQuoteAgeMs: 5000,
      });
      const marks = new Map(
        symbols.map((symbol) => [
          symbol,
          fixed((10 ** (prng.next() * 5 - 1)).toFixed(6)),
        ]),
      );
      const positions = new Map<string, Fixed>();
      let worth = 0;
      symbols.forEach((symbol, at) => {
        if (prng.next() < 0.3) return;
        // From a single lot, far below the smallest order, to 20,000 in worth.
        const mark = Number(marks.get(symbol) ?? 0n) / 1e8;
        const lot = 10 ** -(decimals[at] as number);
        const most = Math.max(1, Math.floor(20_000 / mark / lot));
        const lots = 1 + Math.floor(most * prng.next() ** 6);
        const sign = prng.next() < 0.5 ? -1 : 1;
        const size = fixed((sign * lots * lot).toFixed(decimals[at]));
        positions.set(symbol, size);
        worth += Math.abs(lots * lot * mark);
      });
      const cash = fixed(
        (worth * 1.5 + 1000 + prng.next() * 50_000).toFixed(8),
      );
      restoreAccount(venue, { cash, positions }, marks, clock);
      const label = `seed ${seed}`;
      const book = bookOf(venue.account());
      expect(book.cash, label).toBe(cash);
      expect(
        new Map(book.holdings.map((item) => [item.symbol, item.size])),
        label,
      ).toEqual(positions);
      expect((venue as SimVenue).openOrders(), label).toEqual([]);
    }
  });

  it("is refused for a position nobody quotes", () => {
    const clock = new VirtualClock(START);
    const venue = new PaperVenue({
      clock,
      prng: new Prng(1),
      markets: [perpMarket("AAA", { sizeDecimals: 2, maxLeverage: 20 })],
      deposit: fixed(1000),
      maxQuoteAgeMs: 5000,
    });
    const positions = new Map([["ZZZ", fixed(1)]]);
    expect(() =>
      restoreAccount(venue, { cash: fixed(1), positions }, new Map(), clock),
    ).toThrow(/ZZZ/);
  });
});
