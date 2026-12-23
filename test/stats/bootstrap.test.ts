import { describe, expect, it } from "vitest";
import { Prng } from "../../src/base/index.ts";
import {
  bootstrap,
  clusterBootstrap,
  designEffect,
  mean,
  meanDetectable,
  meanPower,
  meanSampleSize,
  optimalBlockLength,
  pairedClusterBootstrap,
  proportionDetectable,
  proportionPower,
  proportionSampleSize,
  stationaryBootstrap,
  stationaryIndices,
  welchT,
  wilson,
} from "../../src/stats/index.ts";
import { autoregression, draws, frequency, load, near } from "./support.ts";

const series = load<{
  series: Record<string, number[]>;
  blockLength: [string, number][];
}>("timeseries");
const known = load<{
  twoSample: [number, number, number, number][];
  oneSample: [number, number, number, number][];
  twoSampleSize: [number, number, number][];
  detectable: [number, number][];
  proportion: [number, number, number, number, number][];
}>("power");

const spatial = load<{
  values: number[];
  bca: [number, number];
  percentile: [number, number];
}>("bootstrap");

describe("the bootstrap", () => {
  it("both intervals agree with scipy on the spatial test data", () => {
    // The data are Efron and Tibshirani's (1993), the limits scipy's from
    // 200000 resamples.
    const spread = (sample: Float64Array): number => {
      const centre = mean(sample);
      return mean(sample.map((value) => (value - centre) ** 2));
    };
    for (const method of ["bca", "percentile"] as const) {
      const { value, low, high } = bootstrap(spatial.values, spread, {
        prng: new Prng(21),
        level: 0.9,
        resamples: 40_000,
        method,
      });
      expect(value).toBeCloseTo(171.5, 1);
      expect(Math.abs(low - spatial[method][0]), method).toBeLessThan(1.5);
      expect(Math.abs(high - spatial[method][1]), method).toBeLessThan(1.5);
    }
  });

  it("the standard error of a mean comes out as s / sqrt(n)", () => {
    const prng = new Prng(22);
    const values = draws(80, () => prng.exponential());
    const centre = mean(values);
    const exact = Math.sqrt(mean(values.map((v) => (v - centre) ** 2)) / 80);
    const { standardError } = bootstrap(values, mean, { prng });
    near(standardError, exact, 0.03, "standard error");
  });

  it("a sample that does not vary gives a point and not NaN", () => {
    const { low, high } = bootstrap([2, 2, 2], mean, { prng: new Prng(23) });
    expect([low, high]).toEqual([2, 2]);
  });
});

describe("the cluster bootstrap", () => {
  // 30 tasks that differ in how hard they are, 8 trials each.
  const suite = (prng: Prng): Float64Array[] =>
    Array.from({ length: 30 }, () => {
      const rate = prng.chance(0.5) ? 0.9 : 0.3;
      return draws(8, () => (prng.chance(rate) ? 1 : 0));
    });
  const covers = (
    seed: number,
    interval: (tasks: Float64Array[], prng: Prng) => [number, number],
  ) => {
    const prng = new Prng(seed);
    return frequency(600, () => {
      const [low, high] = interval(suite(prng), prng);
      return low <= 0.6 && 0.6 <= high;
    });
  };

  it("covers the true rate, where pooling the trials does not", () => {
    for (const trials of ["resample", "keep"] as const) {
      const { share } = covers(24, (tasks, prng) => {
        const { low, high } = clusterBootstrap(tasks, {
          prng,
          resamples: 400,
          trials,
        });
        return [low, high];
      });
      expect(share, trials).toBeGreaterThan(0.9);
      expect(share, trials).toBeLessThan(0.985);
    }
    const pooled = covers(24, (tasks) => {
      const successes = tasks.reduce((sum, task) => sum + 8 * mean(task), 0);
      const { low, high } = wilson({
        successes: Math.round(successes),
        trials: 240,
      });
      return [low, high];
    });
    expect(pooled.share).toBeLessThan(0.8);
  });

  it("drawing trials as well as tasks is the wider of the two", () => {
    const tasks = suite(new Prng(25)).map((task) => task.slice(0, 2));
    const width = (trials: "resample" | "keep"): number => {
      const { low, high } = clusterBootstrap(tasks, {
        prng: new Prng(26),
        trials,
      });
      return high - low;
    };
    expect(width("resample")).toBeGreaterThan(width("keep"));
  });

  it("pairing removes what makes a task hard", () => {
    const prng = new Prng(27);
    const tasks = Array.from({ length: 25 }, () => {
      const rate = prng.between(0.05, 0.9);
      return {
        baseline: draws(40, () => (prng.chance(rate) ? 1 : 0)),
        candidate: draws(40, () => (prng.chance(rate + 0.08) ? 1 : 0)),
      };
    });
    const paired = pairedClusterBootstrap(tasks, { prng });
    const apart = welchT(
      tasks.map((task) => mean(task.baseline)),
      tasks.map((task) => mean(task.candidate)),
    ).difference;
    expect(paired.low).toBeGreaterThan(0);
    expect(apart.low).toBeLessThan(0);
    near(paired.value, apart.value, 1e-12, "difference");
  });

  it("every task counts once, however many trials it got", () => {
    const tasks = [[1, 1, 1, 1, 1, 1, 1, 1], [0]];
    const { value } = clusterBootstrap(tasks, { prng: new Prng(28) });
    expect(value).toBe(0.5);
  });
});

describe("the stationary bootstrap", () => {
  it("block lengths agree with the arch package", () => {
    for (const [name, length] of series.blockLength) {
      const values = series.series[name] as number[];
      near(optimalBlockLength(values), Math.max(1, length), 1e-10, name);
    }
  });

  it("blocks have the asked mean length and rows are drawn evenly", () => {
    const prng = new Prng(29);
    const indices = new Uint32Array(50);
    const seen = new Float64Array(50);
    let breaks = 0;
    const rounds = 4000;
    for (let round = 0; round < rounds; round += 1) {
      stationaryIndices(indices, 5, prng);
      indices.forEach((row, t) => {
        seen[row] = (seen[row] as number) + 1;
        if (t > 0 && row !== ((indices[t - 1] as number) + 1) % 50) breaks += 1;
      });
    }
    // One start in fifty lands on the row that was next anyway.
    near(breaks / (rounds * 49), 0.2 * 0.98, 0.02, "break rate");
    for (const count of seen) near(count, rounds, 0.15, "row count");
  });

  it("covers the mean of an autocorrelated series, where the plain one fails", () => {
    const prng = new Prng(30);
    const cover = (block: number | undefined) =>
      frequency(400, () => {
        const values = autoregression(400, 0.6, prng);
        const { low, high } = stationaryBootstrap(values, mean, {
          prng,
          resamples: 300,
          ...(block === undefined ? {} : { meanBlock: block }),
        });
        return low <= 0 && 0 <= high;
      }).share;
    expect(cover(undefined)).toBeGreaterThan(0.88);
    expect(cover(1)).toBeLessThan(0.75);
  });
});

describe("power", () => {
  it("t test power and sizes agree with statsmodels", () => {
    for (const [d, n, both, one] of known.twoSample) {
      near(meanPower(d, n, "two-sample"), both, 1e-9, `d ${d} n ${n}`);
      const single = meanPower(d, n, "two-sample", {
        alternative: "one-sided",
      });
      near(single, one, 1e-9, `one-sided d ${d} n ${n}`);
    }
    for (const [d, n, both, one] of known.oneSample) {
      near(meanPower(d, n, "one-sample"), both, 1e-9, `d ${d} n ${n}`);
      const single = meanPower(d, n, "one-sample", {
        alternative: "one-sided",
      });
      near(single, one, 1e-9, `one-sided d ${d} n ${n}`);
    }
    for (const [d, power, n] of known.twoSampleSize) {
      expect(meanSampleSize(d, "two-sample", { power })).toBe(Math.ceil(n));
    }
    for (const [n, d] of known.detectable) {
      near(meanDetectable(n, "two-sample"), d, 1e-6, `n ${n}`);
    }
  });

  it("proportion power and sizes agree with statsmodels", () => {
    for (const [p, q, n, power, size] of known.proportion) {
      const options = { alternative: "one-sided" } as const;
      near(proportionPower(p, q, n, options), power, 1e-9, `${p} to ${q}`);
      expect(proportionSampleSize(p, q, options)).toBe(Math.ceil(size));
    }
  });

  it("the detectable gain is where the sample size formula lands on n", () => {
    const gain = proportionDetectable(0.7, 200) as number;
    expect(proportionPower(0.7, 0.7 + gain, 200)).toBeCloseTo(0.8, 9);
    expect(proportionSampleSize(0.7, 0.7 + gain * 1.0001)).toBe(200);
    // From 95%, ten trials cannot show a gain at all.
    expect(proportionDetectable(0.95, 10)).toBeUndefined();
  });

  it("alike trials cost the design effect", () => {
    expect(designEffect(10, 0)).toBe(1);
    expect(designEffect(10, 1)).toBe(10);
  });
});
