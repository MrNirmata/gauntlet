import { describe, expect, it } from "vitest";
import { Prng } from "../../src/base/prng.ts";
import {
  BoostedTrees,
  type BoostingOptions,
} from "../../src/research/models/boosting.ts";
import {
  fitElasticNet,
  fitRidge,
  LinearModel,
  type Sample,
} from "../../src/research/models/linear.ts";
import {
  IsotonicCalibration,
  LogisticModel,
  logLoss,
  PlattCalibration,
  sigmoid,
} from "../../src/research/models/logistic.ts";
import { againstNaive } from "../../src/research/models/model.ts";
import { Matrix, ols } from "../../src/stats/index.ts";
import { codeOf } from "./helpers.ts";

function rowsOf(x: Matrix): Float64Array[] {
  return Array.from({ length: x.rows }, (_, i) => Float64Array.from(x.row(i)));
}

function linearData(seed: number, rows: number, beta: readonly number[]) {
  const prng = new Prng(seed);
  const x = Matrix.fromRows(
    Array.from({ length: rows }, () =>
      beta.map((_, j) => prng.normal(j, 1 + 3 * j)),
    ),
  );
  const y = Float64Array.from(
    rowsOf(x),
    (row) =>
      2 +
      row.reduce((sum, value, j) => sum + value * (beta[j] as number), 0) +
      prng.normal(0, 1),
  );
  return { x, y };
}

describe("linear models", () => {
  it("ridge without a penalty is least squares", () => {
    const sample = linearData(1, 200, [1, -2, 0.5]);
    const ridge = fitRidge(sample, 0);
    const plain = ols(
      Matrix.fromRows(rowsOf(sample.x).map((row) => [1, ...row])),
      sample.y,
    ).coefficients;
    expect(ridge.intercept).toBeCloseTo(plain[0] as number, 8);
    ridge.coefficients.forEach((value, j) => {
      expect(value).toBeCloseTo(plain[j + 1] as number, 8);
    });
  });

  it("ridge shrinks one column by 1 / (1 + penalty)", () => {
    const sample = linearData(2, 100, [3]);
    const free = fitRidge(sample, 0).coefficients[0] as number;
    const held = fitRidge(sample, 0.25).coefficients[0] as number;
    expect(held).toBeCloseTo(free / 1.25, 10);
  });

  it("a weight of two is the row twice", () => {
    const { x, y } = linearData(3, 40, [1, 1]);
    const weights = y.map((_, i) => (i < 10 ? 2 : 1));
    const twice = {
      x: Matrix.fromRows([...rowsOf(x), ...rowsOf(x).slice(0, 10)]),
      y: Float64Array.from([...y, ...y.slice(0, 10)]),
    };
    const a = fitRidge({ x, y, weights }, 0.1);
    const b = fitRidge(twice, 0.1);
    expect(a.intercept).toBeCloseTo(b.intercept, 10);
    expect(a.coefficients[1]).toBeCloseTo(b.coefficients[1] as number, 10);
  });

  it("the elastic net meets the conditions of its optimum", () => {
    for (let seed = 1; seed <= 20; seed += 1) {
      const sample = linearData(seed, 80, [1, 0, -0.5, 0, 0.02]);
      const n = sample.y.length;
      const penalty = 0.3;
      const l1Share = 0.7;
      const model = fitElasticNet(sample, { penalty, l1Share });
      const left = rowsOf(sample.x).map(
        (row, i) => (sample.y[i] as number) - model.predict(row),
      );
      for (let j = 0; j < 5; j += 1) {
        const column = sample.x.column(j);
        const centre = column.reduce((a, b) => a + b, 0) / n;
        const scale = Math.sqrt(
          column.reduce((a, b) => a + (b - centre) ** 2, 0) / n,
        );
        const beta = (model.coefficients[j] as number) * scale;
        const pull =
          left.reduce(
            (sum, value, i) =>
              sum + (value * ((column[i] as number) - centre)) / scale,
            0,
          ) / n;
        const slope = pull - penalty * (1 - l1Share) * beta;
        const edge = penalty * l1Share;
        const message = `seed ${seed} column ${j}`;
        if (beta === 0) {
          expect(Math.abs(slope), message).toBeLessThanOrEqual(edge + 1e-8);
        } else {
          expect(slope, message).toBeCloseTo(edge * Math.sign(beta), 6);
        }
      }
    }
  });

  it("both beat the mean out of sample when there is a line to find", () => {
    const known = linearData(5, 300, [0.3, 0, 0.1]);
    const later = linearData(6, 300, [0.3, 0, 0.1]);
    const centre = known.y.reduce((a, b) => a + b, 0) / 300;
    const naive = Array.from(later.y, (value) => (value - centre) ** 2);
    for (const model of [
      fitRidge(known, 0.1),
      fitElasticNet(known, { penalty: 0.05, l1Share: 0.5 }),
    ]) {
      const own = rowsOf(later.x).map(
        (row, i) => (model.predict(row) - (later.y[i] as number)) ** 2,
      );
      expect(againstNaive(naive, own).beatsNaive).toBe(true);
    }
  });

  it("the lasso drops columns, and all of them under a large penalty", () => {
    const sample = linearData(4, 200, [2, 0, 0, 0]);
    const some = fitElasticNet(sample, { penalty: 0.4, l1Share: 1 });
    expect(some.coefficients[0]).toBeGreaterThan(1);
    expect([...some.coefficients.slice(1)]).toEqual([0, 0, 0]);
    const none = fitElasticNet(sample, { penalty: 100, l1Share: 1 });
    expect([...none.coefficients]).toEqual([0, 0, 0, 0]);
  });

  it("gives a column that does not vary no say", () => {
    const x = Matrix.fromRows([
      [1, 7],
      [2, 7],
      [3, 7],
    ]);
    const model = fitRidge({ x, y: Float64Array.from([2, 4, 6]) }, 0);
    expect(model.coefficients[1]).toBe(0);
    expect(model.predict([4, 7])).toBeCloseTo(8, 10);
    expect(LinearModel.load(model.save()).save()).toEqual(model.save());
  });
});

describe("logistic regression and its calibration", () => {
  function labelled(seed: number, rows: number) {
    const prng = new Prng(seed);
    const x = Matrix.fromRows(
      Array.from({ length: rows }, () => [prng.normal(), prng.normal(5, 2)]),
    );
    const chance = Float64Array.from(rowsOf(x), ([a = 0, b = 0]) =>
      sigmoid(-2 + 1.5 * a + 0.4 * b),
    );
    return { x, chance, y: chance.map((p) => (prng.chance(p) ? 1 : 0)) };
  }

  it("recovers the coefficients, with a gradient of zero", () => {
    const { x, y } = labelled(1, 20_000);
    const model = LogisticModel.fit({ x, y }, 0);
    expect(Math.abs((model.coefficients[0] as number) - 1.5)).toBeLessThan(0.1);
    expect(Math.abs((model.coefficients[1] as number) - 0.4)).toBeLessThan(
      0.05,
    );
    let pull = 0;
    rowsOf(x).forEach((row, i) => {
      pull += model.predict(row) - (y[i] as number);
    });
    expect(Math.abs(pull / y.length)).toBeLessThan(1e-8);
  });

  it("refuses classes that a line separates, and takes them with a penalty", () => {
    const sample: Sample = {
      x: Matrix.fromRows([[1], [2], [3], [4]]),
      y: Float64Array.from([0, 0, 1, 1]),
    };
    expect(codeOf(() => LogisticModel.fit(sample, 0))).toBe("invalid-argument");
    const model = LogisticModel.fit(sample, 0.01);
    expect(model.predict([4])).toBeGreaterThan(0.9);
    // One value in both classes, and the rest on their own sides.
    const touching: Sample = {
      x: Matrix.fromRows([[1], [2], [2], [3]]),
      y: Float64Array.from([0, 0, 1, 1]),
    };
    expect(codeOf(() => LogisticModel.fit(touching, 0))).toBe(
      "invalid-argument",
    );
  });

  it("beats the base rate out of sample", () => {
    const { x, y } = labelled(2, 3000);
    const rows = rowsOf(x);
    const model = LogisticModel.fit(
      { x: Matrix.fromRows(rows.slice(0, 2000)), y: y.slice(0, 2000) },
      0.001,
    );
    const rate = y.slice(0, 2000).reduce((a, b) => a + b, 0) / 2000;
    const later = rows.slice(2000);
    const naive = later.map((_, i) =>
      logLoss(Math.log(rate / (1 - rate)), y[2000 + i] as number),
    );
    const own = later.map((row, i) =>
      logLoss(model.score(row), y[2000 + i] as number),
    );
    expect(againstNaive(naive, own).beatsNaive).toBe(true);
  });

  // Scores that are three times too sure.
  const { x, chance, y } = labelled(3, 6000);
  const sure = Float64Array.from(chance, (p) => 3 * Math.log(p / (1 - p)) + 1);
  const gap = (predict: (score: number) => number): number =>
    sure.reduce(
      (sum, score, i) =>
        sum + Math.abs(predict(score) - (chance[i] as number)) / sure.length,
      0,
    );

  it("Platt undoes a wrong scale and shift", () => {
    const platt = PlattCalibration.fit(sure, y);
    expect(platt.slope).toBeCloseTo(1 / 3, 1);
    expect(gap((score) => platt.predict(score))).toBeLessThan(0.02);
    expect(gap(sigmoid)).toBeGreaterThan(0.08);
    expect(PlattCalibration.load(platt.save())).toEqual(platt);
  });

  it("isotonic regression is the best curve that never falls", () => {
    const isotonic = IsotonicCalibration.fit(sure, y);
    expect(gap((score) => isotonic.predict(score))).toBeLessThan(0.04);
    // Known answer: pooling 1, 0 gives a half.
    const small = IsotonicCalibration.fit(
      Float64Array.from([1, 2, 3, 4]),
      Float64Array.from([0, 1, 0, 1]),
    );
    expect([1, 2, 3, 4].map((score) => small.predict(score))).toEqual([
      0, 0.5, 0.5, 1,
    ]);
    expect(small.predict(-9)).toBe(0);
    expect(small.predict(9)).toBe(1);
    expect(x.rows).toBe(6000);
  });

  it("isotonic regression does not depend on the order of equal scores", () => {
    for (const outcomes of [
      [1, 0, 0, 1],
      [0, 1, 1, 0],
    ]) {
      const model = IsotonicCalibration.fit(
        Float64Array.from([1, 1, 2, 2]),
        Float64Array.from(outcomes),
      );
      expect(model.predict(1)).toBe(0.5);
      expect(model.predict(2)).toBe(0.5);
    }
  });
});

describe("boosted trees", () => {
  const options = (
    changes: Partial<BoostingOptions> = {},
  ): BoostingOptions => ({
    loss: "squared",
    trees: 100,
    depth: 3,
    learningRate: 0.1,
    minRows: 10,
    l2: 1,
    prng: new Prng(1),
    ...changes,
  });

  // A step and an interaction, neither of which a line can follow.
  const shape = (a: number, b: number): number =>
    (a > 0.3 ? 1 : 0) + (a > 0.3 && b > 0.6 ? 2 : 0);
  function curved(seed: number, rows: number, noise: number): Sample {
    const prng = new Prng(seed);
    const x = Matrix.fromRows(
      Array.from({ length: rows }, () => [prng.next(), prng.next()]),
    );
    const y = Float64Array.from(
      rowsOf(x),
      ([a = 0, b = 0]) => shape(a, b) + prng.normal(0, noise),
    );
    return { x, y };
  }

  it("one tree with one split is the best split of all", () => {
    const x = Matrix.fromRows([[1], [2], [3], [4], [5], [6]]);
    const y = Float64Array.from([0, 0, 0, 0, 9, 9]);
    const model = BoostedTrees.fit(
      { x, y },
      options({ trees: 1, depth: 1, learningRate: 1, minRows: 1, l2: 0 }),
    );
    expect([1, 4, 5, 6].map((value) => model.predict([value]))).toEqual([
      expect.closeTo(0, 10),
      expect.closeTo(0, 10),
      expect.closeTo(9, 10),
      expect.closeTo(9, 10),
    ]);
  });

  it("follow a shape that no line can, and beat the best line out of sample", () => {
    // With 64 bins a split can miss the step by a hundredth of the range.
    const model = BoostedTrees.fit(
      curved(1, 2000, 0.3),
      options({ bins: 256 }),
    );
    const later = curved(2, 1000, 0.3);
    const rows = rowsOf(later.x);
    const square = (predict: (row: Float64Array) => number): number[] =>
      rows.map((row, i) => (predict(row) - (later.y[i] as number)) ** 2);
    const line = fitRidge(curved(1, 2000, 0.3), 0);
    const own = square((row) => model.predict(row));
    expect(
      againstNaive(
        square((row) => line.predict(row)),
        own,
      ).beatsNaive,
    ).toBe(true);
    // The noise has a variance of 0.09 and nothing can be below it.
    expect(own.reduce((a, b) => a + b, 0) / own.length).toBeLessThan(0.11);
  });

  it("never fall in a column that must not, whatever the data says", () => {
    for (let seed = 1; seed <= 15; seed += 1) {
      const prng = new Prng(seed);
      const x = Matrix.fromRows(
        Array.from({ length: 300 }, () => [prng.next(), prng.next()]),
      );
      const y = Float64Array.from(
        rowsOf(x),
        ([a = 0, b = 0]) => Math.sin(9 * a) + 2 * b * a + prng.normal(0, 0.5),
      );
      const grown = (monotone: readonly number[]) =>
        BoostedTrees.fit({ x, y }, options({ monotone, trees: 40, depth: 4 }));
      const falls = (model: BoostedTrees, side: number): boolean => {
        for (let turn = 0; turn < 20; turn += 1) {
          const b = prng.next();
          let before = Number.NEGATIVE_INFINITY;
          for (let a = 0; a <= 1; a += 0.01) {
            const now = side * model.predict([a, b]);
            if (now < before - 1e-12) return true;
            before = now;
          }
        }
        return false;
      };
      expect(falls(grown([1, 0]), 1), `seed ${seed} up`).toBe(false);
      expect(falls(grown([-1, 0]), -1), `seed ${seed} down`).toBe(false);
      expect(falls(grown([0, 0]), 1), `seed ${seed} free`).toBe(true);
    }
  });

  it("stop early on noise and keep the trees up to the best one", () => {
    const prng = new Prng(4);
    const noise = (rows: number): Sample => ({
      x: Matrix.fromRows(
        Array.from({ length: rows }, () => [prng.next(), prng.next()]),
      ),
      y: Float64Array.from({ length: rows }, () => prng.normal()),
    });
    const sample = noise(400);
    const model = BoostedTrees.fit(
      sample,
      options({ trees: 500, validation: noise(400), patience: 10 }),
    );
    expect(model.trees.length).toBeLessThan(30);
    expect(
      BoostedTrees.fit(sample, options({ trees: 200 })).trees,
    ).toHaveLength(200);
  });

  it("give probabilities under the logistic loss", () => {
    const prng = new Prng(6);
    const x = Matrix.fromRows(
      Array.from({ length: 4000 }, () => [prng.next()]),
    );
    const y = Float64Array.from(rowsOf(x), ([a = 0]) =>
      prng.chance(a > 0.5 ? 0.8 : 0.1) ? 1 : 0,
    );
    const model = BoostedTrees.fit(
      { x, y },
      options({ loss: "logistic", depth: 1, trees: 60 }),
    );
    expect(Math.abs(model.predict([0.2]) - 0.1)).toBeLessThan(0.04);
    expect(Math.abs(model.predict([0.8]) - 0.8)).toBeLessThan(0.04);
  });

  it("are the same for the same seed, and load as they were saved", () => {
    const sample = curved(3, 500, 0.2);
    const grown = (seed: number) =>
      BoostedTrees.fit(
        sample,
        options({ rowShare: 0.6, trees: 20, prng: new Prng(seed) }),
      );
    const saved = grown(1).save();
    expect(grown(1).save().digest).toBe(saved.digest);
    expect(grown(2).save().digest).not.toBe(saved.digest);
    const loaded = BoostedTrees.load(
      JSON.parse(JSON.stringify(saved)) as typeof saved,
    );
    expect(loaded.predict([0.4, 0.7])).toBe(grown(1).predict([0.4, 0.7]));
  });
});
