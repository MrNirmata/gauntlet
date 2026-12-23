import { describe, expect, it } from "vitest";
import { Prng } from "../../src/base/prng.ts";
import { GaussianHmm } from "../../src/research/models/hmm.ts";
import { KalmanFilter } from "../../src/research/models/kalman.ts";
import { againstNaive } from "../../src/research/models/model.ts";
import { codeOf } from "./helpers.ts";

const density = (x: number, mean: number, variance: number): number =>
  Math.exp(-((x - mean) ** 2) / (2 * variance)) /
  Math.sqrt(2 * Math.PI * variance);

function regimes(seed: number, length: number) {
  const prng = new Prng(seed);
  let state = 0;
  const states: number[] = [];
  const values = Float64Array.from({ length }, () => {
    if (prng.chance(state === 0 ? 0.02 : 0.05)) state = 1 - state;
    states.push(state);
    return state === 0 ? prng.normal(0.1, 1) : prng.normal(-0.3, 3);
  });
  return { values, states };
}

describe("the hidden Markov model", () => {
  const { values, states } = regimes(1, 6000);
  const model = GaussianHmm.fit(values, { states: 2, prng: new Prng(1) });

  it("recovers the two regimes, the calm one first", () => {
    expect(Math.abs((model.variances[0] as number) - 1)).toBeLessThan(0.1);
    expect(Math.abs((model.variances[1] as number) - 9)).toBeLessThan(0.9);
    expect(Math.abs(model.transition(0, 1) - 0.02)).toBeLessThan(0.008);
    expect(Math.abs(model.transition(1, 0) - 0.05)).toBeLessThan(0.02);
    const right = model
      .filter(values)
      .filter((row, t) => (row[1] as number) > 0.5 === (states[t] === 1));
    expect(right.length / values.length).toBeGreaterThan(0.93);
  });

  it("has the likelihood that a sum over every path of states gives", () => {
    const few = values.slice(0, 9);
    const saved = model.save().state as Record<string, number[]>;
    const { initial = [], transition = [], means = [], variances = [] } = saved;
    let total = 0;
    const atEnd = [0, 0];
    for (let path = 0; path < 2 ** few.length; path += 1) {
      let chance = 1;
      let before = -1;
      few.forEach((value, t) => {
        const state = (path >> t) & 1;
        chance *=
          (before < 0
            ? (initial[state] as number)
            : (transition[before * 2 + state] as number)) *
          density(value, means[state] as number, variances[state] as number);
        before = state;
      });
      total += chance;
      atEnd[before] = (atEnd[before] as number) + chance;
    }
    expect(model.logLikelihood(few)).toBeCloseTo(Math.log(total), 9);
    const last = model.filter(few).at(-1) as Float64Array;
    expect(last[1]).toBeCloseTo((atEnd[1] as number) / total, 9);
  });

  it("does not change what it said about a bar when later bars come", () => {
    const all = model.filter(values.slice(0, 300));
    const part = model.filter(values.slice(0, 200));
    expect(all.slice(0, 200)).toEqual(part);
  });

  it("does not underflow on a long series or on a value far out", () => {
    const long = Float64Array.from([...values, 500]);
    expect(Number.isFinite(model.logLikelihood(long))).toBe(true);
    expect(model.filter(long).at(-1)?.[1]).toBeCloseTo(1, 6);
  });

  it("beats one normal distribution out of sample", () => {
    const later = regimes(2, 1500).values;
    const known = values.length;
    const centre = values.reduce((a, b) => a + b, 0) / known;
    const spread = values.reduce((a, b) => a + (b - centre) ** 2, 0) / known;
    const own: number[] = [];
    const naive: number[] = [];
    for (let t = 100; t < 600; t += 1) {
      const value = later[t] as number;
      own.push(-model.predict(later.subarray(0, t)).logDensity(value));
      naive.push(-Math.log(density(value, centre, spread)));
    }
    expect(againstNaive(naive, own).beatsNaive).toBe(true);
  });

  it("is the same for the same seed, and loads as it was saved", () => {
    const again = GaussianHmm.fit(values, { states: 2, prng: new Prng(1) });
    expect(again.save().digest).toBe(model.save().digest);
    expect(GaussianHmm.load(model.save()).save()).toEqual(model.save());
    expect(
      codeOf(() =>
        GaussianHmm.fit(values.slice(0, 10), { states: 2, prng: new Prng(1) }),
      ),
    ).toBe("invalid-argument");
  });
});

describe("the Kalman filter", () => {
  function level(seed: number, length: number, drift: number, noise: number) {
    const prng = new Prng(seed);
    let state = 10;
    return Float64Array.from({ length }, () => {
      state += prng.normal(0, Math.sqrt(drift));
      return state + prng.normal(0, Math.sqrt(noise));
    });
  }

  it("recovers both variances of a level seen through noise", () => {
    const model = KalmanFilter.fit(level(1, 8000, 0.04, 1));
    expect(Math.abs(model.observation - 1)).toBeLessThan(0.1);
    expect(Math.abs(model.drift - 0.04)).toBeLessThan(0.02);
  });

  it("is exponential smoothing in the long run, with the gain of the theory", () => {
    // Harvey (1989): the gain settles where P = p^2 / (p + 1) + q.
    const model = KalmanFilter.fit(level(2, 500, 0.04, 1));
    const ratio = model.drift / model.observation;
    const settled = (ratio + Math.sqrt(ratio * ratio + 4 * ratio)) / 2;
    const steps = model.filter(level(3, 2000, 0.04, 1));
    const last = steps.at(-1);
    expect(
      ((last?.forecastVariance as number) - model.observation) /
        model.observation,
    ).toBeCloseTo(settled, 6);
  });

  it("is the least squares line when the hidden number stands still", () => {
    const prng = new Prng(4);
    const x = Float64Array.from({ length: 3000 }, () => prng.normal());
    const y = x.map((value) => 1.7 * value + prng.normal(0, 0.5));
    const model = KalmanFilter.fit(y, x);
    const slope =
      x.reduce((sum, value, i) => sum + value * (y[i] as number), 0) /
      x.reduce((sum, value) => sum + value * value, 0);
    expect(Math.abs(model.predict(y, x) - slope)).toBeLessThan(0.02);
    expect(model.drift).toBeLessThan(1e-4);
  });

  it("follows a beta that changes, better than one beta for all time", () => {
    const prng = new Prng(5);
    let beta = 1;
    const x = Float64Array.from({ length: 3000 }, () => prng.normal());
    const y = x.map((value) => {
      beta += prng.normal(0, 0.05);
      return beta * value + prng.normal(0, 0.5);
    });
    const model = KalmanFilter.fit(y.slice(0, 1500), x.slice(0, 1500));
    let xy = 0;
    let xx = 0;
    const own: number[] = [];
    const naive: number[] = [];
    model.filter(y, x).forEach((step, t) => {
      const [a, b] = [x[t] as number, y[t] as number];
      if (t >= 1500) {
        own.push((b - step.forecast) ** 2);
        naive.push((b - (xy / xx) * a) ** 2);
      }
      xy += a * b;
      xx += a * a;
    });
    expect(againstNaive(naive, own).beatsNaive).toBe(true);
  });

  it("does not change what it said about a step when later ones come", () => {
    const y = level(6, 200, 0.04, 1);
    const model = KalmanFilter.fit(y);
    expect(model.filter(y).slice(0, 100)).toEqual(
      model.filter(y.slice(0, 100)),
    );
  });
});
