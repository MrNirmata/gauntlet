import { describe, expect, it } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { formatFixed, ZERO } from "../../src/base/fixed.ts";
import { Prng } from "../../src/base/prng.ts";
import { type FetchLike, HyperliquidInfo } from "../../src/market/info.ts";
import { HOUR_MS } from "../../src/market/interval.ts";
import { WeightLimiter } from "../../src/market/limiter.ts";
import recorded from "./fixtures/info.json" with { type: "json" };
import { drive, fakeInfo } from "./support.ts";

const NOW = Date.UTC(2026, 11, 23, 1, 31);

function setup(handle: Parameters<typeof fakeInfo>[1]) {
  const clock = new VirtualClock(NOW);
  const { fetch, asked } = fakeInfo(clock, handle);
  const info = new HyperliquidInfo({ fetch, clock, prng: new Prng(1) });
  return { clock, asked, info };
}

const answers = recorded as Record<string, unknown>;
const fromRecording = (body: { type: string }): unknown => answers[body.type];

describe("the info client on recorded answers", () => {
  it("joins listings and contexts, and leaves out what a dead market has not", async () => {
    const { clock, info } = setup(fromRecording);
    const { listings, contexts } = await drive(clock, info.metaAndContexts());
    const btc = listings.find(({ instrument }) => instrument.symbol === "BTC");
    expect(btc?.delisted).toBe(false);
    expect(btc?.instrument).toMatchObject({ sizeDecimals: 5, maxLeverage: 40 });
    expect(contexts.get("BTC")).toMatchObject({
      markPrice: 4_737_000_000_000n,
      midPrice: 4_737_850_000_000n,
      funding: 0.0000125,
      openInterest: 46608.76784,
    });
    const matic = contexts.get("MATIC");
    expect(
      listings.find(({ instrument }) => instrument.symbol === "MATIC")
        ?.delisted,
    ).toBe(true);
    expect(matic).toMatchObject({ markPrice: 37_621_000n });
    expect(
      matic &&
        ["midPrice", "premium", "impactPrices"].some((key) => key in matic),
    ).toBe(false);
  });

  it("reads candles, funding, the book, mids, and predicted funding", async () => {
    const { clock, info, asked } = setup(fromRecording);
    const range = { from: 1_797_976_800_000, to: 1_797_991_200_000 };
    const page = await drive(clock, info.candlePage("BTC", "1h", range));
    expect(page.candles).toHaveLength(4);
    expect(page.candles[0]).toEqual({
      t: 1_797_976_800_000,
      open: 48033,
      high: 49593,
      low: 47964,
      close: 48752,
      volume: 12747.44621,
      trades: 81864,
    });
    expect(asked[0]?.body.req).toEqual({
      coin: "BTC",
      interval: "1h",
      startTime: range.from,
      endTime: range.to - 1,
    });
    const funding = await drive(clock, info.fundingPage("BTC", range));
    expect(funding.map(({ t }) => t)).toEqual([
      1_797_980_400_003, 1_797_984_000_038, 1_797_987_600_043,
    ]);
    const book = await drive(clock, info.book("BTC"));
    expect(book.bids[0]).toEqual({ price: 4_739_400_000_000n, size: 211_000n });
    const mids = await drive(clock, info.allMids());
    expect(formatFixed(mids.get("BTC") ?? ZERO)).toBe(
      recorded.allMids.BTC.replace(/\.0$/, ""),
    );
    expect(mids.size).toBe(Object.keys(recorded.allMids).length);
    const predicted = await drive(clock, info.predictedFundings());
    expect(
      predicted.find(
        ({ symbol, venue }) => symbol === "BTC" && venue === "HlPerp",
      )?.intervalMs,
    ).toBe(HOUR_MS);
    // This one came without its interval.
    const bare = predicted.find(({ intervalMs }) => intervalMs === undefined);
    expect(bare).toMatchObject({ venue: "BinPerp", rate: 0 });
  });

  // One field at a time is taken away, given another type, or given a value
  // that cannot be, in every answer.
  it("refuses an answer with any field missing or of another type", async () => {
    const range = { from: 1_797_976_800_000, to: 1_797_991_200_000 };
    const cases: [
      string,
      readonly string[],
      (info: HyperliquidInfo) => Promise<unknown>,
    ][] = [
      [
        "candleSnapshot",
        ["t", "T", "s", "i", "o", "c", "h", "l", "v", "n"],
        (info) => info.candlePage("BTC", "1h", range),
      ],
      [
        "fundingHistory",
        ["coin", "fundingRate", "premium", "time"],
        (info) => info.fundingPage("BTC", range),
      ],
    ];
    for (const [type, fields, ask] of cases) {
      const rows = answers[type] as Record<string, unknown>[];
      for (const field of fields) {
        for (const bad of [undefined, null, {}, "x", -1, "1e5", "", " 1"]) {
          const changed = [
            ...rows.slice(0, -1),
            { ...rows.at(-1), [field]: bad },
          ];
          const { clock, info, asked } = setup(() => changed);
          await expect(
            drive(clock, ask(info)),
            `${type}.${field} = ${JSON.stringify(bad)}`,
          ).rejects.toMatchObject({ code: "corrupt" });
          // Asking again gets the same answer.
          expect(asked).toHaveLength(1);
        }
      }
    }
  });

  it("refuses contexts that are not as many as the listings", async () => {
    const [meta, contexts] = recorded.metaAndAssetCtxs as [unknown, unknown[]];
    const { clock, info } = setup(() => [meta, contexts.slice(1)]);
    await expect(drive(clock, info.metaAndContexts())).rejects.toThrow(
      "as long as the universe",
    );
  });

  it("refuses a book that is not sorted and one of another symbol", async () => {
    const [bids, asks] = recorded.l2Book.levels as [unknown[], unknown[]];
    for (const levels of [
      [bids.toReversed(), asks],
      [bids, asks.toReversed()],
      [bids],
    ]) {
      const { clock, info } = setup(() => ({ ...recorded.l2Book, levels }));
      await expect(drive(clock, info.book("BTC"))).rejects.toMatchObject({
        code: "corrupt",
      });
    }
    const { clock, info } = setup(fromRecording);
    await expect(drive(clock, info.book("ETH"))).rejects.toThrow(
      "book.coin is not ETH",
    );
  });
});

describe("the info client when things go wrong", () => {
  it("waits out a 429 and then gets its answer", async () => {
    const { clock, info, asked } = setup((_, count) =>
      count < 4 ? new Response("null", { status: 429 }) : recorded.l2Book,
    );
    await drive(clock, info.book("BTC"));
    expect(asked).toHaveLength(4);
    // Three waits, which together are most of the minute the budget is for.
    expect((asked[3]?.at ?? 0) - NOW).toBeGreaterThanOrEqual(45_000);
  });

  it("tries a 500 and a broken connection again, and gives up in the end", async () => {
    let calls = 0;
    const clock = new VirtualClock(NOW);
    const fetch: FetchLike = async () => {
      calls += 1;
      if (calls === 1) throw new TypeError("fetch failed");
      return new Response("null", { status: 500 });
    };
    const info = new HyperliquidInfo({ fetch, clock, prng: new Prng(1) });
    await expect(drive(clock, info.book("NOPE"))).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("unknown symbol"),
    });
    expect(calls).toBe(5);
  });

  it("does not repeat a request the server calls malformed", async () => {
    const { clock, info, asked } = setup(
      () => new Response("Failed to deserialize", { status: 422 }),
    );
    await expect(drive(clock, info.allMids())).rejects.toMatchObject({
      code: "invalid-argument",
    });
    expect(asked).toHaveLength(1);
  });

  it("gives up on an answer that never comes, and on a body that never ends", async () => {
    const clock = new VirtualClock(NOW);
    const hung = new HyperliquidInfo({
      clock,
      prng: new Prng(1),
      fetch: () => new Promise(() => {}),
    });
    await expect(drive(clock, hung.allMids())).rejects.toMatchObject({
      code: "timeout",
    });
    const megabyte = new Uint8Array(1024 * 1024).fill(32);
    const endless = new HyperliquidInfo({
      clock,
      prng: new Prng(1),
      fetch: async () =>
        new Response(
          new ReadableStream({ pull: (to) => to.enqueue(megabyte) }),
        ),
    });
    await expect(drive(clock, endless.allMids())).rejects.toThrow(
      "larger than",
    );
  });

  it("stops when the caller does", async () => {
    const { clock, info, asked } = setup(
      () => new Response("null", { status: 500 }),
    );
    const stop = new AbortController();
    const pending = info.book("BTC", stop.signal);
    pending.catch(() => {});
    await clock.advance(100);
    stop.abort();
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });
    await clock.advance(60_000);
    expect(asked).toHaveLength(1);
  });
});

describe("the weight budget", () => {
  it("never has more than its budget in any window, whatever the requests cost", async () => {
    for (let seed = 0; seed < 10; seed += 1) {
      const prng = new Prng(seed);
      const clock = new VirtualClock(0);
      const limiter = new WeightLimiter({ clock, budget: 100, windowMs: 1000 });
      const spent: { from: number; to: number; weight: number }[] = [];
      const jobs = Array.from({ length: 60 }, async () => {
        const reserved = 1 + prng.int(60);
        const turn = await limiter.reserve(reserved);
        const from = clock.now();
        await clock.sleep(1 + prng.int(400));
        const weight = Math.ceil(reserved * prng.next());
        turn.settle(weight);
        spent.push({ from, to: clock.now(), weight });
      });
      await drive(clock, Promise.all(jobs));
      // The server counts a request at some instant between its start and its
      // end. This takes the worst one for each window.
      for (const { from: edge } of spent) {
        const inside = spent
          .filter(
            ({ from, to }) => to >= edge && from < edge + 1000 && from >= edge,
          )
          .reduce((sum, { weight }) => sum + weight, 0);
        expect(inside, `seed ${seed}, window at ${edge}`).toBeLessThanOrEqual(
          100,
        );
      }
    }
  });

  it("lets the next one in as soon as a request turns out to be cheap", async () => {
    const clock = new VirtualClock(0);
    const limiter = new WeightLimiter({ clock, budget: 100, windowMs: 60_000 });
    const first = await limiter.reserve(90);
    let entered = false;
    const second = limiter.reserve(50).then(() => {
      entered = true;
    });
    await clock.advance(10);
    expect(entered).toBe(false);
    first.settle(20);
    await clock.advance(1);
    expect(entered).toBe(true);
    await second;
    expect(limiter.used).toBe(70);
  });

  it("gives up its place when the caller stops waiting", async () => {
    const clock = new VirtualClock(0);
    const limiter = new WeightLimiter({
      clock,
      budget: 10,
      windowMs: 1000,
      maxWaiting: 1,
    });
    (await limiter.reserve(10)).settle(10);
    const stop = new AbortController();
    const waiting = limiter.reserve(5, stop.signal);
    waiting.catch(() => {});
    await expect(limiter.reserve(5)).rejects.toMatchObject({
      code: "limit-exceeded",
    });
    stop.abort();
    await expect(waiting).rejects.toMatchObject({ code: "cancelled" });
    await clock.advance(1001);
    expect(limiter.used).toBe(0);
    await expect(limiter.reserve(11)).rejects.toMatchObject({
      code: "limit-exceeded",
    });
  });
});
