import { describe, expect, it } from "vitest";
import { Prng } from "../../src/base/prng.ts";
import {
  alignCandles,
  lastClosedRows,
  lastFundingRows,
  resample,
} from "../../src/market/align.ts";
import { DAY_MS, HOUR_MS } from "../../src/market/interval.ts";
import { candleSeries, fundingSeries } from "../../src/market/series.ts";
import type { Candle } from "../../src/market/types.ts";

function randomCandles(prng: Prng, start: number, length: number): Candle[] {
  const rows: Candle[] = [];
  for (let hour = 0; hour < length; hour += 1) {
    if (prng.chance(0.03)) continue;
    const prices = Array.from({ length: 4 }, () => 50 + prng.int(100)).sort(
      (a, b) => a - b,
    ) as [number, number, number, number];
    rows.push({
      t: (start + hour) * HOUR_MS,
      low: prices[0],
      open: prices[1],
      close: prices[2],
      high: prices[3],
      volume: prng.int(1000),
      trades: prng.int(50),
    });
  }
  return rows;
}

describe("resample", () => {
  it("gives the bars that a scan of every UTC window gives", () => {
    for (let seed = 0; seed < 40; seed += 1) {
      const prng = new Prng(seed);
      const hours = prng.pick([2, 4, 8, 24]);
      const target = hours * HOUR_MS;
      const rows = randomCandles(prng, 480_000 + prng.int(50), 200);
      const { series, partial } = resample(
        candleSeries("X", HOUR_MS, rows),
        target,
      );
      const bars: unknown[] = [];
      const short: unknown[] = [];
      const first = Math.floor((rows[0] as Candle).t / target) * target;
      for (let t = first; t <= (rows.at(-1) as Candle).t; t += target) {
        const inside = rows.filter((row) => row.t >= t && row.t < t + target);
        if (inside.length === 0) continue;
        if (inside.length < hours) {
          short.push({ t, have: inside.length, need: hours });
          continue;
        }
        bars.push([
          t,
          inside[0]?.open,
          Math.max(...inside.map(({ high }) => high)),
          Math.min(...inside.map(({ low }) => low)),
          inside.at(-1)?.close,
          inside.reduce((sum, { volume }) => sum + volume, 0),
          inside.reduce((sum, { trades }) => sum + trades, 0),
        ]);
      }
      const made = Array.from({ length: series.length }, (_, bar) =>
        [
          series.t,
          series.open,
          series.high,
          series.low,
          series.close,
          series.volume,
          series.trades,
        ].map((column) => column[bar]),
      );
      expect(made, `seed ${seed}`).toEqual(bars);
      expect(partial, `seed ${seed}`).toEqual(short);
    }
  });

  it("does not make a bar of its last candles before the bar is over", () => {
    const rows = Array.from({ length: 7 }, (_, hour) => ({
      t: hour * HOUR_MS,
      open: 1,
      high: 1,
      low: 1,
      close: 1,
      volume: 1,
      trades: 1,
    }));
    const { series, partial } = resample(
      candleSeries("X", HOUR_MS, rows),
      4 * HOUR_MS,
    );
    expect(Array.from(series.t)).toEqual([0]);
    expect(partial).toEqual([{ t: 4 * HOUR_MS, have: 3, need: 4 }]);
  });

  it.each([HOUR_MS, 5 * HOUR_MS, 1.5 * HOUR_MS, 2 * DAY_MS, HOUR_MS / 2])(
    "refuses a target of %i ms",
    (target) => {
      const series = candleSeries("X", HOUR_MS, []);
      expect(() => resample(series, target)).toThrow("do not make");
    },
  );
});

describe("alignCandles", () => {
  it("puts every candle in its row and NaN with a zero mask everywhere else", () => {
    for (let seed = 0; seed < 20; seed += 1) {
      const prng = new Prng(seed);
      const inputs = ["A", "B", "C"].map((symbol) => ({
        symbol,
        rows: randomCandles(prng, 1000 + prng.int(30), 60 + prng.int(60)),
      }));
      const panel = alignCandles(
        inputs.map(({ symbol, rows }) => candleSeries(symbol, HOUR_MS, rows)),
        prng.pick(["all", "common"]),
      );
      for (const { symbol, rows } of inputs) {
        const byTime = new Map(rows.map((row) => [row.t, row]));
        const series = panel.series.get(symbol);
        const mask = panel.present.get(symbol);
        panel.t.forEach((t, row) => {
          const label = `seed ${seed}, ${symbol}, row ${row}`;
          const candle = byTime.get(t);
          expect(series?.close[row], label).toBe(candle?.close ?? Number.NaN);
          expect(mask?.[row], label).toBe(candle ? 1 : 0);
        });
      }
      const steps = new Set(
        panel.t.slice(1).map((t, row) => t - (panel.t[row] as number)),
      );
      expect([...steps], `seed ${seed}`).toEqual([HOUR_MS]);
    }
  });

  it("covers the whole span or only the shared one", () => {
    const flat = (from: number, to: number, symbol: string) =>
      candleSeries(
        symbol,
        HOUR_MS,
        Array.from({ length: to - from }, (_, i) => ({
          t: (from + i) * HOUR_MS,
          open: 1,
          high: 1,
          low: 1,
          close: 1,
          volume: 1,
          trades: 1,
        })),
      );
    const items = [flat(0, 10, "A"), flat(4, 12, "B")];
    expect(alignCandles(items).length).toBe(12);
    const common = alignCandles(items, "common");
    expect([common.t[0], common.length]).toEqual([4 * HOUR_MS, 6]);
    expect(
      alignCandles([flat(0, 2, "A"), flat(5, 6, "B")], "common").length,
    ).toBe(0);
  });
});

describe("the joins by time", () => {
  it("shows a slow candle only once it has closed", () => {
    const slow = candleSeries(
      "X",
      4 * HOUR_MS,
      [8, 12].map((hour) => ({
        t: hour * HOUR_MS,
        open: 1,
        high: 1,
        low: 1,
        close: hour,
        volume: 1,
        trades: 1,
      })),
    );
    const hours = Float64Array.from(
      [8, 11, 12, 13, 15, 16],
      (hour) => hour * HOUR_MS,
    );
    expect(Array.from(lastClosedRows(slow, hours))).toEqual([
      -1, -1, 0, 0, 0, 1,
    ]);
    const justBefore = Float64Array.of(12 * HOUR_MS - 1);
    expect(lastClosedRows(slow, justBefore)[0]).toBe(-1);
  });

  it("never returns a row that was not known, and never an older one than it could", () => {
    for (let seed = 0; seed < 50; seed += 1) {
      const prng = new Prng(seed);
      const candles = candleSeries("X", HOUR_MS, randomCandles(prng, 10, 80));
      const funding = fundingSeries(
        "X",
        Array.from(candles.t, (t) => ({ t, symbol: "X", rate: 0, premium: 0 })),
      );
      const at = Float64Array.from({ length: 200 }, () =>
        prng.int(100 * HOUR_MS),
      ).sort();
      const closed = lastClosedRows(candles, at);
      const paid = lastFundingRows(funding, at);
      at.forEach((time, index) => {
        const label = `seed ${seed}, time ${time}`;
        const known = Array.from(candles.t).findLastIndex(
          (t) => t + HOUR_MS <= time,
        );
        expect(closed[index], label).toBe(known);
        expect(paid[index], label).toBe(
          Array.from(funding.t).findLastIndex((t) => t <= time),
        );
      });
    }
  });
});
