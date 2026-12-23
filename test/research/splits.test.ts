import { describe, expect, it } from "vitest";
import { Prng } from "../../src/base/prng.ts";
import { selectionPaths } from "../../src/research/crossval.ts";
import { annualSharpe } from "../../src/research/metrics.ts";
import {
  combinatorialPurged,
  purgedKFold,
  walkForward,
} from "../../src/research/splits.ts";
import { Matrix } from "../../src/stats/index.ts";
import { codeOf } from "./helpers.ts";

function randomSpans(prng: Prng, count: number) {
  const start: number[] = [];
  let at = 0;
  for (let row = 0; row < count; row += 1) {
    at += prng.int(3);
    start.push(at);
  }
  return { start, end: start.map((from) => from + prng.int(12)) };
}

describe("walk-forward splits", () => {
  it("tests every bar after the first training part once, and never trains near it", () => {
    for (let seed = 1; seed <= 100; seed += 1) {
      const prng = new Prng(seed);
      const options = {
        length: 100 + prng.int(400),
        trainBars: 20 + prng.int(50),
        testBars: 1 + prng.int(60),
        purgeBars: prng.int(20),
        mode: prng.pick(["anchored", "rolling"] as const),
      };
      const folds = walkForward(options);
      const tested = folds.flatMap(({ test }) =>
        Array.from({ length: test.to - test.from }, (_, i) => test.from + i),
      );
      const first = options.trainBars + options.purgeBars;
      expect(tested, `seed ${seed}`).toEqual(
        Array.from({ length: options.length - first }, (_, i) => first + i),
      );
      for (const { train, test } of folds) {
        expect(test.from - train.to, `seed ${seed}`).toBe(options.purgeBars);
        if (options.mode === "anchored") expect(train.from).toBe(0);
        else expect(train.to - train.from).toBe(options.trainBars);
      }
    }
  });

  it("refuses a history with nothing left to test", () => {
    const options = {
      length: 100,
      trainBars: 90,
      testBars: 10,
      purgeBars: 10,
      mode: "anchored",
    } as const;
    expect(codeOf(() => walkForward(options))).toBe("invalid-argument");
  });
});

describe("purged splits", () => {
  it("keep exactly the rows that a check of every pair keeps", () => {
    for (let seed = 1; seed <= 60; seed += 1) {
      const prng = new Prng(seed);
      const spans = randomSpans(prng, 60);
      const embargo = prng.int(6);
      const splits = [
        ...purgedKFold(spans, 5, embargo),
        ...combinatorialPurged(spans, { groups: 5, testGroups: 1, embargo })
          .splits,
      ];
      for (const { train, test } of splits) {
        const from = Math.min(...[...test].map((row) => spans.start[row] ?? 0));
        const last = Math.max(...[...test].map((row) => spans.end[row] ?? 0));
        const kept = spans.start.flatMap((start, row) => {
          if (test.includes(row)) return [];
          const end = spans.end[row] as number;
          return end < from || start > last + embargo ? [row] : [];
        });
        expect([...train], `seed ${seed}`).toEqual(kept);
        // What purging is for, said once more without the ranges.
        for (const a of train) {
          for (const b of test) {
            const apart =
              (spans.end[a] as number) < (spans.start[b] as number) ||
              (spans.start[a] as number) > (spans.end[b] as number);
            expect(apart, `seed ${seed} rows ${a} ${b}`).toBe(true);
          }
        }
      }
    }
  });

  it("make the number of paths of the book, each with every group once", () => {
    const rows = Array.from({ length: 60 }, (_, row) => row);
    const { splits, paths } = combinatorialPurged(
      { start: rows, end: rows },
      { groups: 6, testGroups: 2, embargo: 0 },
    );
    // C(6, 2) splits and C(5, 1) paths: Lopez de Prado (2018), figure 12.1.
    expect(splits).toHaveLength(15);
    expect(paths).toHaveLength(5);
    const used = new Set<string>();
    for (const path of paths) {
      path.forEach((split, group) => {
        expect(splits[split]?.testGroups).toContain(group);
        used.add(`${split}/${group}`);
      });
    }
    expect(used.size).toBe(30);
  });
});

describe("choosing the best configuration out of sample", () => {
  const options = { groups: 6, testGroups: 2, purge: 0, barsPerYear: 1 };

  it("gives the record of a column that is always the best", () => {
    const prng = new Prng(1);
    const good = Float64Array.from({ length: 600 }, () => prng.normal(0.5, 1));
    const bad = good.map((value) => value - 1);
    const { sharpes } = selectionPaths(
      Matrix.fromColumns([bad, good]),
      options,
    );
    for (const value of sharpes) {
      expect(value).toBeCloseTo(annualSharpe(good, 1), 10);
    }
  });

  it("shows no profit in the best of many worthless columns", () => {
    let chosen = 0;
    let best = 0;
    const seeds = 40;
    for (let seed = 1; seed <= seeds; seed += 1) {
      const prng = new Prng(seed);
      const columns = Array.from({ length: 30 }, () =>
        Float64Array.from({ length: 300 }, () => prng.normal(0, 1)),
      );
      const { sharpes } = selectionPaths(Matrix.fromColumns(columns), options);
      chosen += sharpes.reduce((a, b) => a + b, 0) / sharpes.length / seeds;
      best += Math.max(...columns.map((item) => annualSharpe(item, 1))) / seeds;
    }
    // The best of 30 looks like two standard errors, 1 / sqrt(300) each.
    expect(best).toBeGreaterThan(0.1);
    expect(chosen).toBeLessThan(0.02);
  });
});
