import { describe, expect, it } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { Prng } from "../../src/base/prng.ts";
import { buildDataset } from "../../src/market/dataset.ts";
import {
  downloadDataset,
  fetchCandles,
  fetchFunding,
} from "../../src/market/history.ts";
import { HyperliquidInfo } from "../../src/market/info.ts";
import { HOUR_MS } from "../../src/market/interval.ts";
import { drive, fakeInfo } from "./support.ts";

// 01:31 UTC, half an hour into a candle.
const NOW = Date.UTC(2026, 11, 23, 1, 31);
const OPEN = Date.UTC(2026, 11, 23, 1);

type Exchange = {
  // First candle, in hours before the open one.
  readonly since?: number;
  readonly holes?: ReadonlySet<number>;
  readonly keeps?: number;
  readonly page?: number;
  // How far the server's clock is from ours.
  readonly skewMs?: number;
};

// Behaves as the API was seen to: only the last 5000 candles, funding 500 at a
// time from the oldest, stamped some milliseconds after the hour.
function exchange(options: Exchange = {}) {
  const {
    since = 9000,
    holes = new Set(),
    keeps = 5000,
    page = 500,
    skewMs = 0,
  } = options;
  const clock = new VirtualClock(NOW);
  const hours = Array.from(
    { length: since + 1 },
    (_, i) => OPEN - (since - i) * HOUR_MS,
  );
  const { fetch, asked } = fakeInfo(clock, (body) => {
    const serve = (value: unknown) =>
      Response.json(value, {
        headers: { date: new Date(clock.now() + skewMs).toUTCString() },
      });
    if (body.type === "meta") {
      return serve({
        universe: [{ name: "BTC", szDecimals: 5, maxLeverage: 40 }],
      });
    }
    if (body.type === "candleSnapshot") {
      const req = body.req as { startTime: number; endTime: number };
      return serve(
        hours
          .slice(-keeps)
          .filter(
            (t) =>
              t + HOUR_MS > req.startTime && t <= req.endTime && !holes.has(t),
          )
          .map((t) => ({
            t,
            T: t + HOUR_MS - 1,
            s: "BTC",
            i: "1h",
            o: "10.5",
            c: "11.0",
            h: "12.0",
            l: "10.0",
            v: "3.5",
            n: 2,
          })),
      );
    }
    const startTime = Number(body.startTime);
    const endTime = Number(body.endTime);
    return serve(
      hours
        .map((t, i) => ({ t: t + (i % 150), hour: t }))
        .filter(
          ({ t, hour }) => t >= startTime && t <= endTime && !holes.has(hour),
        )
        .slice(0, page)
        .map(({ t }) => ({
          coin: "BTC",
          fundingRate: "0.0000125",
          premium: "-0.0001",
          time: t,
        })),
    );
  });
  return {
    clock,
    asked,
    info: new HyperliquidInfo({ fetch, clock, prng: new Prng(1) }),
  };
}

describe("fetchCandles", () => {
  it("leaves the open candle out and says what is too old to be served", async () => {
    const { clock, info } = exchange();
    const from = OPEN - 6000 * HOUR_MS;
    const history = await drive(
      clock,
      fetchCandles(info, "BTC", "1h", { from, to: NOW }),
    );
    expect(history.rows).toHaveLength(4999);
    expect(history.rows.at(-1)?.t).toBe(OPEN - HOUR_MS);
    expect(history.closedTo).toBe(OPEN);
    expect(history.missing).toEqual([
      { from, to: OPEN - 4999 * HOUR_MS, rows: 1001, reason: "before-first" },
    ]);
  });

  it("pages when more is served than fits one answer, without a seam", async () => {
    const { clock, info, asked } = exchange({ since: 12_000, keeps: 12_000 });
    const range = { from: OPEN - 11_000 * HOUR_MS, to: NOW };
    const history = await drive(clock, fetchCandles(info, "BTC", "1h", range));
    expect(asked).toHaveLength(3);
    expect(history.rows).toHaveLength(11_000);
    expect(history.missing).toEqual([]);
    const steps = history.rows
      .slice(1)
      .map(({ t }, i) => t - (history.rows[i]?.t ?? 0));
    expect(new Set(steps)).toEqual(new Set([HOUR_MS]));
  });

  it("names a hole and the reason it is one", async () => {
    const holes = new Set([
      OPEN - 10 * HOUR_MS,
      OPEN - 9 * HOUR_MS,
      OPEN - HOUR_MS,
    ]);
    const { clock, info } = exchange({ holes });
    const range = { from: OPEN - 20 * HOUR_MS, to: NOW };
    const history = await drive(clock, fetchCandles(info, "BTC", "1h", range));
    expect(history.missing).toEqual([
      {
        from: OPEN - 10 * HOUR_MS,
        to: OPEN - 8 * HOUR_MS,
        rows: 2,
        reason: "hole",
      },
      { from: OPEN - HOUR_MS, to: OPEN, rows: 1, reason: "after-last" },
    ]);
  });

  // This machine says 01:31. If the server says 00:59, the candle of 00:00 is
  // still open, whatever is written on the wall here.
  it.each([
    [-32 * 60_000, OPEN - HOUR_MS],
    [0, OPEN],
    [3 * HOUR_MS, OPEN],
  ])(
    "trusts the earlier clock when the server's is off by %i ms",
    async (skewMs, closedTo) => {
      const { clock, info } = exchange({ skewMs });
      const range = { from: OPEN - 10 * HOUR_MS, to: NOW };
      const history = await drive(
        clock,
        fetchCandles(info, "BTC", "1h", range),
      );
      expect(history.closedTo).toBe(closedTo);
      expect(history.rows.at(-1)?.t).toBe(closedTo - HOUR_MS);
    },
  );
});

describe("fetchFunding", () => {
  it("pages to the end and gives each payment the hour it was due", async () => {
    const { clock, info, asked } = exchange();
    const range = { from: OPEN - 1200 * HOUR_MS, to: OPEN };
    const history = await drive(
      clock,
      fetchFunding(info, "BTC", range, HOUR_MS),
    );
    expect(history.rows).toHaveLength(1201);
    expect(history.rows.every(({ t }) => t % HOUR_MS === 0)).toBe(true);
    expect([history.rows[0]?.t, history.rows.at(-1)?.t]).toEqual([
      range.from,
      range.to,
    ]);
    expect(history.missing).toEqual([]);
    expect(asked).toHaveLength(4);
  });

  it("reports a payment that is not there", async () => {
    const holes = new Set([OPEN - 5 * HOUR_MS]);
    const { clock, info } = exchange({ holes });
    const range = { from: OPEN - 10 * HOUR_MS, to: OPEN };
    const history = await drive(
      clock,
      fetchFunding(info, "BTC", range, HOUR_MS),
    );
    expect(history.missing).toEqual([
      {
        from: OPEN - 5 * HOUR_MS,
        to: OPEN - 4 * HOUR_MS,
        rows: 1,
        reason: "hole",
      },
    ]);
  });
});

describe("downloadDataset", () => {
  it("makes something the store accepts, funding up to the last close", async () => {
    const { clock, info } = exchange();
    const { input } = await drive(
      clock,
      downloadDataset(info, {
        name: "x",
        symbols: ["BTC"],
        interval: "1h",
        range: { from: OPEN - 48 * HOUR_MS, to: NOW },
      }),
    );
    const { manifest, funding, instruments } = buildDataset(input);
    expect(manifest).toMatchObject({
      from: OPEN - 48 * HOUR_MS,
      to: OPEN,
      rows: 48 + 49,
    });
    expect(funding.get("BTC")?.t.at(-1)).toBe(OPEN);
    expect(instruments.get("BTC")?.sizeDecimals).toBe(5);
  });

  it("asks for nothing when a symbol is not listed", async () => {
    const { clock, info, asked } = exchange();
    const range = { from: OPEN - 48 * HOUR_MS, to: NOW };
    const request = {
      name: "x",
      symbols: ["BTC", "NOPE"],
      interval: "1h",
      range,
    } as const;
    await expect(
      drive(clock, downloadDataset(info, request)),
    ).rejects.toMatchObject({ code: "not-found" });
    expect(asked).toHaveLength(1);
  });
});
