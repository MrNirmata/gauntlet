import { describe, expect, it } from "vitest";
import { Prng } from "../../src/base/index.ts";
import {
  backtestOverfitting,
  hansenSpa,
  Matrix,
  realityCheck,
} from "../../src/stats/index.ts";
import { allNear, draws, frequency, load, near } from "./support.ts";

const known = load<{
  returns: number[][];
  overfitting: {
    blocks: number;
    logits: number[];
    probability: number;
    loss: number;
  };
  performance: number[][];
  tests: {
    meanBlock: number;
    draws: number;
    statistic: number;
    white: number;
    liberal: number;
    consistent: number;
    conservative: number;
  };
}>("snooping");

const noise = (
  rows: number,
  columns: number,
  prng: Prng,
  mean: (column: number) => number = () => 0,
): Matrix =>
  new Matrix(
    rows,
    columns,
    draws(rows * columns, (at) => prng.normal(mean(at % columns))),
  );

describe("the probability of backtest overfitting", () => {
  it("agrees split by split with a direct version of the formulas", () => {
    const { blocks, logits, probability, loss } = known.overfitting;
    const result = backtestOverfitting(Matrix.fromRows(known.returns), blocks);
    allNear(result.logits, logits, 1e-10, "logit");
    expect(result.probability).toBe(probability);
    expect(result.lossProbability).toBe(loss);
    // 62 rows in 6 blocks: two are left out.
    expect([result.splits, result.rows]).toEqual([20, 60]);
  });

  it("is about a half for noise and about 0 for one real strategy", () => {
    const prng = new Prng(71);
    let sum = 0;
    for (let round = 0; round < 30; round += 1) {
      sum += backtestOverfitting(noise(400, 20, prng), 8).probability;
    }
    expect(Math.abs(sum / 30 - 0.5)).toBeLessThan(0.15);
    const real = noise(400, 20, prng, (column) => (column === 3 ? 0.5 : 0));
    expect(backtestOverfitting(real, 8).probability).toBeLessThan(0.02);
  });

  it("a configuration that never traded is a 0 and not a NaN", () => {
    const returns = noise(80, 3, new Prng(72));
    for (let row = 0; row < 80; row += 1) returns.set(row, 1, 0);
    const { logits } = backtestOverfitting(returns, 8);
    expect(logits.every(Number.isFinite)).toBe(true);
  });

  it("splits that cannot be made are refused", () => {
    const returns = noise(40, 3, new Prng(73));
    expect(() => backtestOverfitting(returns, 7)).toThrow("even");
    expect(() => backtestOverfitting(returns, 22)).toThrow("even number to 20");
    expect(() => backtestOverfitting(noise(9, 1, new Prng(1)))).toThrow("two");
  });
});

describe("tests for the best of many strategies", () => {
  const performance = Matrix.fromRows(known.performance);

  it("p-values agree with a direct version of the formulas", () => {
    const { meanBlock, statistic, ...reference } = known.tests;
    const options = { prng: new Prng(74), meanBlock, resamples: 20_000 };
    const spa = hansenSpa(performance, options);
    near(spa.statistic, statistic, 1e-9, "SPA statistic");
    const white = realityCheck(performance, options);
    for (const [name, actual, expected] of [
      ["White", white.pValue, reference.white],
      ["liberal", spa.liberal, reference.liberal],
      ["consistent", spa.pValue, reference.consistent],
      ["conservative", spa.conservative, reference.conservative],
    ] as const) {
      // Four standard errors of the difference of two simulated shares.
      const slack = 4 * Math.sqrt((expected * (1 - expected) * 1.5) / 20_000);
      expect(Math.abs(actual - expected), name).toBeLessThan(slack + 1e-4);
    }
    expect(spa.liberal).toBeLessThanOrEqual(spa.pValue);
    expect(spa.pValue).toBeLessThanOrEqual(spa.conservative);
  });

  it("twenty worthless strategies pass about as often as one should", () => {
    const prng = new Prng(75);
    const options = { prng, resamples: 199, meanBlock: 1 };
    const spa = frequency(800, () => {
      return hansenSpa(noise(150, 20, prng), options).pValue <= 0.1;
    });
    expect(spa.share).toBeLessThan(0.1 + spa.slack(0.1));
    expect(spa.share).toBeGreaterThan(0.05);
    const white = frequency(800, () => {
      return realityCheck(noise(150, 20, prng), options).pValue <= 0.1;
    });
    expect(white.share).toBeLessThan(0.1 + white.slack(0.1));
  });

  it("bad variants blunt the reality check and not Hansen's test", () => {
    const prng = new Prng(76);
    // One good column, shifted to a t statistic of 2.7, and thirty that lose
    // and are far noisier.
    const padded = noise(300, 31, prng);
    const good = padded.column(0);
    const shift = 2.7 / Math.sqrt(300) - good.reduce((a, b) => a + b, 0) / 300;
    for (let row = 0; row < 300; row += 1) {
      for (let k = 0; k < 31; k += 1) {
        const z = padded.get(row, k);
        padded.set(row, k, k === 0 ? shift + z : -1.5 + 5 * z);
      }
    }
    const options = { prng, resamples: 999, meanBlock: 1 };
    const spa = hansenSpa(padded, options);
    expect(spa.best).toBe(0);
    expect(spa.pValue).toBeLessThan(0.02);
    // The conservative version still counts all thirty.
    expect(spa.conservative).toBeGreaterThan(5 * spa.pValue);
    expect(realityCheck(padded, options).pValue).toBeGreaterThan(0.2);
  });

  it("strategies that all lose get a p-value of 1", () => {
    const prng = new Prng(77);
    const losing = noise(200, 4, prng, () => -1);
    const spa = hansenSpa(losing, { prng, resamples: 200 });
    expect([spa.statistic, spa.pValue]).toEqual([0, 1]);
  });

  it("a column that is the benchmark counts for nothing", () => {
    const prng = new Prng(78);
    const table = noise(100, 2, prng, (column) => (column === 0 ? 0.6 : 0));
    for (let row = 0; row < 100; row += 1) table.set(row, 1, 0);
    const spa = hansenSpa(table, { prng, resamples: 500, meanBlock: 2 });
    expect(spa.best).toBe(0);
    expect(spa.pValue).toBeLessThan(0.01);
    // A constant gain has no risk to measure it against. In binary its mean
    // is off by a bit, and that must not become the best statistic.
    for (let row = 0; row < 100; row += 1) table.set(row, 1, 0.1);
    expect(() => hansenSpa(table, { prng, meanBlock: 2 })).toThrow("constant");
  });
});
