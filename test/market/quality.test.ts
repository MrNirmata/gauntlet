import { describe, expect, it } from "vitest";
import { Prng } from "../../src/base/prng.ts";
import { HOUR_MS } from "../../src/market/interval.ts";
import {
  checkCandles,
  checkFunding,
  fillGaps,
  type QualityIssue,
} from "../../src/market/quality.ts";
import { candleSeries, fundingSeries } from "../../src/market/series.ts";
import type { Candle } from "../../src/market/types.ts";

function walk(length: number, seed = 1): Candle[] {
  const prng = new Prng(seed);
  let price = 100;
  return Array.from({ length }, (_, hour) => {
    const open = price;
    price *= Math.exp(prng.normal(0, 0.01));
    return {
      t: hour * HOUR_MS,
      open,
      high: Math.max(open, price) * 1.001,
      low: Math.min(open, price) * 0.999,
      close: price,
      volume: 1,
      trades: 1,
    };
  });
}

const found = (rows: readonly Candle[]): Partial<QualityIssue>[] =>
  checkCandles(candleSeries("X", HOUR_MS, rows)).map(
    ({ check, count, at }) => ({
      check,
      count,
      at,
    }),
  );

function change(row: number, by: Partial<Candle>): Candle[] {
  return walk(200).map((candle, index) =>
    index === row ? { ...candle, ...by } : candle,
  );
}

describe("checkCandles", () => {
  it("finds nothing in a clean series", () => {
    expect(found(walk(5000))).toEqual([]);
  });

  it.each<[string, Partial<Candle>]>([
    ["high under low", { high: 1, low: 2, open: 1.5, close: 1.5 }],
    ["high under close", { high: 100, low: 90, open: 95, close: 100.1 }],
    ["low over open", { high: 110, low: 100, open: 99, close: 105 }],
    ["a price of zero", { low: 0 }],
  ])("reports %s", (_, by) => {
    expect(found(change(50, by))).toContainEqual({
      check: "ohlc",
      count: 1,
      at: [50 * HOUR_MS],
    });
  });

  it("reports a gap by its first missing candle and its length", () => {
    const rows = walk(100).filter((_, hour) => hour < 40 || hour > 44);
    expect(found(rows)).toEqual([
      { check: "gap", count: 5, at: [40 * HOUR_MS] },
    ]);
  });

  it("tells duplicates from rows in the wrong order", () => {
    const rows = walk(50);
    const [a, b] = [rows[10] as Candle, rows[11] as Candle];
    expect(found([...rows.slice(0, 11), a, ...rows.slice(11)])).toEqual([
      { check: "duplicate", count: 1, at: [a.t] },
    ]);
    const swapped = rows.with(10, b).with(11, a);
    expect(found(swapped)).toEqual([
      { check: "out-of-order", count: 1, at: [a.t] },
    ]);
  });

  it("reports a time off the grid, a NaN, and negative volume", () => {
    expect(found(change(20, { t: 20 * HOUR_MS + 5 }))[0]).toEqual({
      check: "misaligned",
      count: 1,
      at: [20 * HOUR_MS + 5],
    });
    expect(found(change(20, { close: Number.NaN }))).toEqual([
      { check: "not-finite", count: 1, at: [20 * HOUR_MS] },
    ]);
    expect(found(change(20, { volume: -1 }))).toEqual([
      { check: "negative-volume", count: 1, at: [20 * HOUR_MS] },
    ]);
  });

  it("reports a run without volume once, from its start", () => {
    const rows = walk(100).map((row, hour) =>
      (hour >= 30 && hour < 40) || hour === 60 ? { ...row, volume: 0 } : row,
    );
    expect(found(rows)).toEqual([
      { check: "zero-volume", count: 1, at: [30 * HOUR_MS] },
    ]);
  });

  it("finds a bad print that is large enough to hide itself from a plain z-score", () => {
    const rows = walk(30);
    const spiked = rows.with(15, {
      ...(rows[15] as Candle),
      close: 1e6,
      high: 1e6,
    });
    const outliers = found(spiked).find(({ check }) => check === "outlier");
    // Up to the print and back down.
    expect(outliers).toEqual({
      check: "outlier",
      count: 2,
      at: [15 * HOUR_MS, 16 * HOUR_MS],
    });
  });

  it("does not take the move across a gap for an outlier", () => {
    const rows = walk(300)
      .filter((_, hour) => hour < 100 || hour >= 200)
      .map((row) =>
        row.t < 150 * HOUR_MS
          ? row
          : {
              ...row,
              open: row.open * 3,
              high: row.high * 3,
              low: row.low * 3,
              close: row.close * 3,
            },
      );
    expect(found(rows).map(({ check }) => check)).toEqual(["gap"]);
  });
});

describe("checkFunding", () => {
  it("holds an hourly rate to the documented cap, and an 8 hour one to eight times it", () => {
    const rows = [0.005, -0.0051, 0.001].map((rate, hour) => ({
      t: hour * 8 * HOUR_MS,
      symbol: "X",
      rate,
      premium: 0,
    }));
    const hourly = checkFunding(fundingSeries("X", rows));
    expect(hourly.find(({ check }) => check === "funding-cap")?.count).toBe(1);
    expect(hourly.find(({ check }) => check === "gap")?.count).toBe(14);
    expect(checkFunding(fundingSeries("X", rows), 8 * HOUR_MS)).toEqual([]);
  });
});

describe("fillGaps", () => {
  const rows = walk(10).filter((_, hour) => hour !== 4 && hour !== 5);
  const series = candleSeries("X", HOUR_MS, rows);

  it("fills nothing unless it is asked to", () => {
    const { series: same, filled } = fillGaps(series);
    expect(same).toBe(series);
    expect(Array.from(filled)).toEqual(new Array(8).fill(0));
  });

  it("carries the last close and marks what it made up", () => {
    const { series: whole, filled } = fillGaps(series, "previous-close");
    expect(Array.from(filled)).toEqual([0, 0, 0, 0, 1, 1, 0, 0, 0, 0]);
    const close = series.close[3];
    for (const column of [whole.open, whole.high, whole.low, whole.close]) {
      expect([column[4], column[5]]).toEqual([close, close]);
    }
    expect([whole.volume[4], whole.volume[6]]).toEqual([0, 1]);
    expect(checkCandles(whole)).toEqual([]);
  });
});
