import { describe, expect, it } from "vitest";
import { Prng } from "../../src/base/prng.ts";
import type { CandleSeries } from "../../src/market/index.ts";
import { gridOf } from "../../src/research/data.ts";
import {
  centredRanks,
  fractionalDifference,
  fractionalWeights,
  fundingCarry,
  momentum,
  RollingMoments,
  realizedVolatility,
  relativeVolume,
  reversal,
  trailingZScore,
  VOLATILITY_ESTIMATORS,
} from "../../src/research/features.ts";
import {
  horizonLabels,
  tripleBarrierLabels,
  uniquenessWeights,
} from "../../src/research/labels.ts";
import { candles, codeOf, fundingAt, market, noise } from "./helpers.ts";

const mean = (values: readonly number[]): number =>
  values.reduce((a, b) => a + b, 0) / values.length;
const variance = (values: readonly number[]): number => {
  const centre = mean(values);
  return (
    values.reduce((sum, v) => sum + (v - centre) ** 2, 0) / (values.length - 1)
  );
};
const btc = (seed: number, bars: number): CandleSeries =>
  noise(seed, bars).candles.get("BTC") as CandleSeries;

function near(found: number, expected: number, message: string): void {
  if (Number.isNaN(expected)) expect(found, message).toBeNaN();
  else {
    const size = Math.max(1e-300, Math.abs(expected));
    expect(Math.abs(found - expected) / size, message).toBeLessThan(1e-7);
  }
}

describe("rolling moments", () => {
  it("are those of the window computed from nothing, also around holes", () => {
    for (let seed = 1; seed <= 50; seed += 1) {
      const prng = new Prng(seed);
      const size = 2 + prng.int(20);
      const values = Array.from({ length: 300 }, () =>
        prng.chance(0.01) ? Number.NaN : prng.normal(1e4, 1),
      );
      const moments = new RollingMoments(size);
      values.forEach((value, at) => {
        moments.push(value);
        const window = values.slice(Math.max(0, at + 1 - size), at + 1);
        const whole = window.length === size && !window.some(Number.isNaN);
        const message = `seed ${seed} at ${at}`;
        near(moments.mean, whole ? mean(window) : Number.NaN, message);
        // Two values that nearly agree have a variance near zero, and the
        // error is that of the values around it, which vary by 1.
        if (whole) {
          const gap = Math.abs(moments.variance - variance(window));
          expect(gap, message).toBeLessThan(1e-9);
        } else expect(moments.variance, message).toBeNaN();
      });
    }
  });

  it("do not remember a huge value that has left the window", () => {
    const moments = new RollingMoments(4);
    for (const value of [1e15, 1, 2, 3, 4, 5, 6, 7]) moments.push(value);
    expect(moments.mean).toBe(5.5);
    expect(moments.variance).toBeCloseTo(5 / 3, 12);
  });
});

describe("volatility estimators", () => {
  // Each formula written out for one window, from the papers.
  const LN2 = Math.LN2;
  const { log } = Math;
  type Bar = { o: number; h: number; l: number; c: number; before: number };
  const rs = ({ o, h, l, c }: Bar): number =>
    log(h / c) * log(h / o) + log(l / c) * log(l / o);
  const naive: Record<string, (window: Bar[]) => number> = {
    "close-close": (w) => variance(w.map((b) => log(b.c / b.before))),
    parkinson: (w) => mean(w.map((b) => log(b.h / b.l) ** 2)) / (4 * LN2),
    "garman-klass": (w) =>
      mean(
        w.map(
          (b) =>
            0.5 * log(b.h / b.l) ** 2 - (2 * LN2 - 1) * log(b.c / b.o) ** 2,
        ),
      ),
    "rogers-satchell": (w) => mean(w.map(rs)),
    "yang-zhang": (w) => {
      const n = w.length;
      const k = 0.34 / (1.34 + (n + 1) / (n - 1));
      return (
        variance(w.map((b) => log(b.o / b.before))) +
        k * variance(w.map((b) => log(b.c / b.o))) +
        (1 - k) * mean(w.map(rs))
      );
    },
  };

  it.each(VOLATILITY_ESTIMATORS)("%s is the formula of its paper", (name) => {
    const series = btc(7, 200);
    const found = realizedVolatility(series, name, 24);
    for (let bar = 24; bar < 200; bar += 1) {
      const window = Array.from({ length: 24 }, (_, i): Bar => {
        const at = bar - 23 + i;
        return {
          o: series.open[at] as number,
          h: series.high[at] as number,
          l: series.low[at] as number,
          c: series.close[at] as number,
          before: series.close[at - 1] as number,
        };
      });
      near(
        found[bar] as number,
        Math.sqrt((naive[name] as (w: Bar[]) => number)(window)),
        `bar ${bar}`,
      );
    }
    expect(found[10]).toBeNaN();
  });

  it("find the volatility of a path of many small steps", () => {
    const prng = new Prng(3);
    const steps = 400;
    const sigma = 0.01;
    let price = 100;
    const rows = Array.from({ length: 2000 }, () => {
      const open = price;
      let high = price;
      let low = price;
      for (let i = 0; i < steps; i += 1) {
        price *= Math.exp(prng.normal(0, sigma / Math.sqrt(steps)));
        high = Math.max(high, price);
        low = Math.min(low, price);
      }
      return { open, high, low, close: price };
    });
    const series = candles("A", {
      open: rows.map((row) => row.open),
      high: rows.map((row) => row.high),
      low: rows.map((row) => row.low),
      close: rows.map((row) => row.close),
    });
    for (const name of VOLATILITY_ESTIMATORS) {
      const found = realizedVolatility(series, name, 1900).at(-1) as number;
      // A path in steps does not reach the highest point of a smooth one, so
      // the four that use the range come out a few percent low.
      expect(found / sigma, name).toBeGreaterThan(0.93);
      expect(found / sigma, name).toBeLessThan(1.04);
    }
  });
});

describe("other features", () => {
  it("momentum skips the last bars, and reversal is its negative", () => {
    const close = Float64Array.from([1, 2, 4, 8, 16]);
    expect(momentum(close, 2, 1)[4]).toBeCloseTo(Math.log(4), 12);
    expect(momentum(close, 2, 1)[2]).toBeNaN();
    expect(reversal(close, 1)[1]).toBeCloseTo(-Math.log(2), 12);
  });

  it("carry is the mean of the last rate known at each close", () => {
    const [item] = gridOf(
      market(
        [candles("A", { close: [1, 1, 1, 1] })],
        [
          fundingAt("A", [
            [1, 0.01],
            [2, 0.03],
            [3, 0.05],
          ]),
        ],
      ),
    ).symbols;
    if (!item) throw new Error("no symbol");
    // Paid by the closes: 0.01, 0.03, 0.05, and still 0.05.
    expect([...fundingCarry(item, 2)].slice(1)).toEqual([
      expect.closeTo(0.02, 12),
      expect.closeTo(0.04, 12),
      expect.closeTo(0.05, 12),
    ]);
  });

  it("relative volume leaves the bar itself out of what is usual", () => {
    const found = relativeVolume(Float64Array.from([1, 3, 8, 0]), 2);
    expect(found[2]).toBeCloseTo(Math.log(4), 12);
    expect(found[3]).toBeNaN();
  });

  it("a trailing z-score does not change when the series goes on", () => {
    const prng = new Prng(9);
    const values = Float64Array.from({ length: 100 }, () => prng.normal());
    const all = trailingZScore(values, 10);
    const part = trailingZScore(values.slice(0, 60), 10);
    expect(all.slice(0, 60)).toEqual(part);
    expect(trailingZScore(new Float64Array(20).fill(3), 10)[15]).toBeNaN();
  });

  it("ranks run from -0.5 to 0.5, share ties, and leave holes out", () => {
    expect([...centredRanks([5, 1, Number.NaN, 3])]).toEqual([
      0.5,
      -0.5,
      Number.NaN,
      0,
    ]);
    expect([...centredRanks([2, 2])]).toEqual([0, 0]);
    expect([...centredRanks([7])]).toEqual([0]);
  });

  it("fractional weights are the binomial series", () => {
    // (1 - x)^0.5 = 1 - x/2 - x^2/8 - x^3/16 - 5x^4/128
    const expected = [1, -1 / 2, -1 / 8, -1 / 16, -5 / 128];
    fractionalWeights(0.5, 5).forEach((value, k) => {
      expect(value).toBeCloseTo(expected[k] as number, 14);
    });
    const line = Float64Array.from([3, 5, 9, 17]);
    expect([...fractionalDifference(line, 1, 2)].slice(1)).toEqual([2, 4, 8]);
    expect([...fractionalDifference(line, 0, 1)]).toEqual([...line]);
  });

  it("two half differences make one whole", () => {
    const prng = new Prng(2);
    const values = Float64Array.from({ length: 80 }, () => prng.normal());
    const width = 40;
    const w = fractionalWeights(0.5, width);
    // The weights convolved with themselves are 1, -1, 0, 0, ...
    for (let k = 0; k < width; k += 1) {
      let sum = 0;
      for (let i = 0; i <= k; i += 1) {
        sum += (w[i] as number) * (w[k - i] as number);
      }
      expect(sum).toBeCloseTo(k === 0 ? 1 : k === 1 ? -1 : 0, 12);
    }
    expect(fractionalDifference(values, 0.5, width)[38]).toBeNaN();
  });
});

describe("labels", () => {
  it("a horizon label is what a trade at the next open earns", () => {
    const series = candles("A", {
      open: [100, 101, 105, 110, 120],
      close: [101, 105, 110, 120, 125],
    });
    const { start, end, value } = horizonLabels(series, 2);
    expect([...start]).toEqual([0, 1]);
    expect([...end]).toEqual([3, 4]);
    expect(value[0]).toBeCloseTo(110 / 101 - 1, 12);
    expect(value[1]).toBeCloseTo(120 / 105 - 1, 12);
  });

  const barrier = (bars: Parameters<typeof candles>[1]) => {
    const series = candles("A", bars);
    return tripleBarrierLabels(series, {
      // Barriers at 10% up and 10% down in logs.
      volatility: new Float64Array(series.length).fill(0.1 / Math.sqrt(3)),
      profit: 1,
      stop: 1,
      horizon: 3,
    });
  };
  const up = Math.exp(0.1);
  const down = Math.exp(-0.1);

  it("a barrier label leaves at the first barrier it meets", () => {
    const { touched, end, value } = barrier({
      open: [100, 100, 100, 100, 100],
      high: [100, 100, 112, 100, 100],
      low: [100, 100, 100, 85, 100],
      close: [100, 100, 100, 100, 100],
    });
    expect([touched[0], end[0]]).toEqual([1, 2]);
    expect(value[0]).toBeCloseTo(up - 1, 12);
    // Entered at the open of bar 3, which falls through the stop.
    expect([touched[2], end[2]]).toEqual([-1, 3]);
    expect(value[2]).toBeCloseTo(down - 1, 12);
  });

  it("counts a bar that meets both barriers as the stop", () => {
    const { touched } = barrier({
      open: [100, 100, 100, 100],
      high: [100, 120, 100, 100],
      low: [100, 80, 100, 100],
      close: [100, 100, 100, 100],
    });
    expect(touched[0]).toBe(-1);
  });

  it("leaves at the open when that is already past the stop", () => {
    const { value } = barrier({
      open: [100, 100, 70, 100],
      close: [100, 100, 70, 100],
    });
    expect(value[0]).toBeCloseTo(-0.3, 12);
  });

  it("ends with time when no barrier is met, and not without all its bars", () => {
    const { touched, end, start } = barrier({
      open: [100, 100, 100, 100, 100],
      close: [100, 100, 100, 101, 100],
    });
    expect([...start]).toEqual([0, 1]);
    expect([touched[0], end[0]]).toEqual([0, 3]);
  });

  it("weights by uniqueness are the mean of one over the labels alive", () => {
    for (let seed = 1; seed <= 50; seed += 1) {
      const prng = new Prng(seed);
      const start = Array.from({ length: 30 }, () => prng.int(40));
      const end = start.map((from) => from + 1 + prng.int(10));
      const found = uniquenessWeights({ start, end });
      start.forEach((from, row) => {
        const parts: number[] = [];
        for (let bar = from + 1; bar <= (end[row] as number); bar += 1) {
          const alive = start.filter(
            (other, i) => other < bar && bar <= (end[i] as number),
          ).length;
          parts.push(1 / alive);
        }
        expect(found[row], `seed ${seed} row ${row}`).toBeCloseTo(
          mean(parts),
          10,
        );
      });
    }
    expect(codeOf(() => uniquenessWeights({ start: [1], end: [1] }))).toBe(
      "invalid-argument",
    );
  });
});
