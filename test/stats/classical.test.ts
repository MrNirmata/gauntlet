import { describe, expect, it } from "vitest";
import { Prng } from "../../src/base/index.ts";
import {
  type Alternative,
  benjaminiHochberg,
  benjaminiYekutieli,
  bonferroni,
  type Count,
  chiSquareFit,
  clopperPearson,
  fisherExact,
  holm,
  kolmogorovSf,
  kolmogorovSmirnov,
  kolmogorovSmirnovTwoSample,
  Matrix,
  mannWhitney,
  mcnemarExact,
  newcombe,
  normal,
  pairedPermutationTest,
  pairedT,
  permutationTest,
  romanoWolf,
  twoProportionTest,
  welchT,
  wilcoxonSignedRank,
  wilson,
} from "../../src/stats/index.ts";
import { allNear, draws, frequency, load, near } from "./support.ts";

type Sides = Record<Alternative, number>;
type Pair = [number, number];
const known = load<{
  a: number[];
  b: number[];
  pair: number[];
  tiedA: number[];
  tiedB: number[];
  tiedPair: number[];
  bigA: number[];
  bigB: number[];
  bigPair: number[];
  welch: { statistic: number; freedom: number; p: Sides; interval: Pair };
  paired: { statistic: number; p: number; interval: Pair };
  mannWhitneyExact: { statistic: number; p: Sides };
  mannWhitneyTied: { statistic: number } & Sides;
  mannWhitneyLarge: { statistic: number; p: Sides };
  wilcoxonExact: { statistic: number } & Sides;
  wilcoxonTied: { statistic: number } & Sides;
  wilcoxonLarge: { p: Sides };
  permutation: { statistic: number } & Sides;
  permutationTied: { statistic: number } & Sides;
  proportions: {
    baseline: Count;
    candidate: Count;
    wilson: Pair;
    clopperPearson: Pair;
    newcombe: Pair;
    z: Pair;
    fisher: Sides;
  }[];
  mcnemar: [number, number, number][];
  pValues: number[];
  adjusted: Record<"bonferroni" | "holm" | "bh" | "by", number[]>;
  romanoWolf: { observed: number[]; null: number[][]; adjusted: number[] };
  ks: {
    oneSample: Pair;
    sf: [number, number, number][];
    twoSample: Pair;
    twoSampleTied: { statistic: number; pValue: number };
  };
  chiSquare: [number[], number[], number, number];
}>("classical");

const SIDES = ["two-sided", "greater", "less"] as const;

describe("proportions", () => {
  it("intervals and tests agree with statsmodels and scipy", () => {
    for (const row of known.proportions) {
      const { baseline, candidate } = row;
      const label = JSON.stringify([baseline, candidate]);
      const score = wilson(candidate);
      allNear([score.low, score.high], row.wilson, 1e-12, `wilson ${label}`);
      const exact = clopperPearson(candidate);
      allNear([exact.low, exact.high], row.clopperPearson, 1e-11, label);
      const gap = newcombe(baseline, candidate);
      allNear([gap.low, gap.high], row.newcombe, 1e-10, `newcombe ${label}`);
      const z = twoProportionTest(baseline, candidate);
      allNear([z.statistic, z.pValue], row.z, 1e-10, `z ${label}`);
      for (const side of SIDES) {
        const p = fisherExact(baseline, candidate, side).pValue;
        near(p, row.fisher[side], 1e-10, `fisher ${side} ${label}`);
      }
    }
    for (const [lost, won, p] of known.mcnemar) {
      near(mcnemarExact(lost, won).pValue, p, 1e-12, `${lost} to ${won}`);
    }
  });

  it("an agent that never failed is not claimed to never fail", () => {
    expect(wilson({ successes: 10, trials: 10 }).low).toBeCloseTo(0.7225, 4);
    expect(wilson({ successes: 10, trials: 10 }).high).toBe(1);
    // The rule of three: about 3 / n at one-sided 95%.
    const { low } = clopperPearson({ successes: 300, trials: 300 }, 0.9);
    expect(low).toBeCloseTo(0.05 ** (1 / 300), 12);
  });

  it("Clopper-Pearson covers at every rate, summed over all outcomes", () => {
    const n = 23;
    const limits = Array.from({ length: n + 1 }, (_, successes) =>
      clopperPearson({ successes, trials: n }),
    );
    for (let p = 0.01; p < 1; p += 0.01) {
      let covered = 0;
      let mass = (1 - p) ** n;
      limits.forEach(({ low, high }, k) => {
        if (low <= p && p <= high) covered += mass;
        mass *= ((n - k) / (k + 1)) * (p / (1 - p));
      });
      expect(covered, `p = ${p}`).toBeGreaterThanOrEqual(0.95);
    }
  });

  it("greater means the candidate is better, in every test", () => {
    const worse = { successes: 4, trials: 20 };
    const better = { successes: 17, trials: 20 };
    const low = [1, 2, 3, 4, 5, 6.5];
    const high = [4, 5, 7, 8, 9, 11];
    const prng = new Prng(1);
    const p = [
      twoProportionTest(worse, better, "greater"),
      fisherExact(worse, better, "greater"),
      mcnemarExact(1, 14, "greater"),
      welchT(low, high, { alternative: "greater" }),
      pairedT(low, high, { alternative: "greater" }),
      mannWhitney(low, high, "greater"),
      wilcoxonSignedRank(low, high, "greater"),
      permutationTest(low, high, { alternative: "greater", prng }),
      pairedPermutationTest(low, high, { alternative: "greater", prng }),
    ];
    for (const { test, pValue } of p) expect(pValue, test).toBeLessThan(0.05);
    expect(newcombe(worse, better).low).toBeGreaterThan(0);
    expect(welchT(low, high).difference.low).toBeGreaterThan(0);
  });

  it("counts that cannot be are refused", () => {
    expect(() => wilson({ successes: 3, trials: 2 })).toThrow("3 successes");
    expect(() => wilson({ successes: 0, trials: 0 })).toThrow("at least 1");
    expect(() => wilson({ successes: 1, trials: 2 }, 95)).toThrow("level");
  });
});

describe("means and ranks", () => {
  it("the t tests agree with scipy", () => {
    const welch = welchT(known.a, known.b, { level: 0.9 });
    near(welch.statistic, known.welch.statistic, 1e-12, "statistic");
    near(welch.freedom, known.welch.freedom, 1e-12, "freedom");
    const { low, high } = welch.difference;
    allNear([low, high], known.welch.interval, 1e-11, "interval");
    for (const alternative of SIDES) {
      const { pValue } = welchT(known.a, known.b, { alternative });
      near(pValue, known.welch.p[alternative], 1e-11, alternative);
    }
    const paired = pairedT(known.a, known.pair);
    near(paired.statistic, known.paired.statistic, 1e-11, "paired");
    near(paired.pValue, known.paired.p, 1e-11, "paired p");
    allNear(
      [paired.difference.low, paired.difference.high],
      known.paired.interval,
      1e-10,
      "paired interval",
    );
  });

  it("small rank tests are exact, checked by listing every arrangement", () => {
    for (const side of SIDES) {
      const free = mannWhitney(known.a, known.b, side);
      expect(free.exact).toBe(true);
      expect(free.statistic).toBe(known.mannWhitneyExact.statistic);
      near(free.pValue, known.mannWhitneyExact.p[side], 1e-12, side);
      const tied = mannWhitney(known.tiedA, known.tiedB, side);
      expect(tied.statistic).toBe(known.mannWhitneyTied.statistic);
      near(tied.pValue, known.mannWhitneyTied[side], 1e-12, `tied ${side}`);
      const signed = wilcoxonSignedRank(known.a, known.pair, side);
      near(signed.pValue, known.wilcoxonExact[side], 1e-12, side);
      const both = wilcoxonSignedRank(known.tiedA, known.tiedPair, side);
      expect(both.statistic).toBe(known.wilcoxonTied.statistic);
      near(both.pValue, known.wilcoxonTied[side], 1e-12, `tied ${side}`);
    }
  });

  it("differences that tie on paper tie here, whatever rounding did", () => {
    // 0.7 - 0.6 and 0.2 - 0.1 are two different doubles.
    const rates = wilcoxonSignedRank([0.6, 0.1, 0.5], [0.7, 0.2, 0.4]);
    expect(rates.statistic).toBe(4);
    const whole = wilcoxonSignedRank([6, 1, 5], [7, 2, 4]);
    expect(rates.pValue).toBe(whole.pValue);
  });

  it("large rank tests agree with scipy's corrected normal limit", () => {
    for (const side of SIDES) {
      const ranks = mannWhitney(known.bigA, known.bigB, side);
      expect(ranks.exact).toBe(false);
      expect(ranks.statistic).toBe(known.mannWhitneyLarge.statistic);
      near(ranks.pValue, known.mannWhitneyLarge.p[side], 1e-11, side);
      const signed = wilcoxonSignedRank(known.bigA, known.bigPair, side);
      near(signed.pValue, known.wilcoxonLarge.p[side], 1e-11, side);
    }
  });

  it("permutation tests are exact when every relabeling can be tried", () => {
    const prng = new Prng(2);
    const options = { prng, resamples: 20_000 };
    for (const alternative of SIDES) {
      const free = permutationTest(known.a, known.b, {
        ...options,
        alternative,
      });
      expect(free.exact).toBe(true);
      near(free.pValue, known.permutation[alternative], 1e-12, alternative);
      const tied = permutationTest(known.tiedA, known.tiedB, {
        ...options,
        alternative,
      });
      near(tied.pValue, known.permutationTied[alternative], 1e-12, alternative);
    }
  });

  it("a sampled permutation test is near the exact one and never 0", () => {
    const sampled = permutationTest(known.a, known.b, {
      prng: new Prng(3),
      resamples: 9999,
    });
    expect(sampled.exact).toBe(false);
    const exact = known.permutation["two-sided"];
    expect(Math.abs(sampled.pValue - exact)).toBeLessThan(0.02);
    const far = draws(40, (index) => index / 1000);
    const { pValue } = permutationTest(
      far,
      far.map((value) => value + 9),
      { prng: new Prng(4), resamples: 999 },
    );
    expect(pValue).toBeCloseTo(2 / 1000, 12);
  });

  it("flipping every sign gives the exact paired permutation p-value", () => {
    // Five differences of one sign: only the data and its mirror are as far
    // out, so p = 2 / 2^5.
    const zero = [0, 0, 0, 0, 0];
    const test = pairedPermutationTest(zero, [1, 2, 0.5, 3, 1.5], {
      prng: new Prng(5),
    });
    expect(test.exact).toBe(true);
    expect(test.pValue).toBe(2 / 32);
    // Over 32 pairs, more than one word of random bits is used.
    const prng = new Prng(6);
    const noise = draws(70, () => prng.normal());
    const { pValue } = pairedPermutationTest(
      noise,
      noise.map(() => 0),
      {
        prng,
      },
    );
    const t = pairedT(
      noise,
      noise.map(() => 0),
    ).pValue;
    expect(Math.abs(pValue - t)).toBeLessThan(0.03);
  });

  it("a gain that only rounding makes uneven is not a p-value of 0", () => {
    // Plus 0.1 on every task. The differences vary in the 17th digit.
    const before = [0.6, 0.1, 0.2, 0.7];
    const after = [0.7, 0.2, 0.3, 0.8];
    const gaps = after.map((value, index) => value - (before[index] ?? 0));
    expect(new Set(gaps).size).toBeGreaterThan(1);
    expect(() => pairedT(before, after)).toThrow("do not vary");
    // Equal up to rounding is equal.
    expect(wilcoxonSignedRank([0.3], [0.1 + 0.2]).pValue).toBe(1);
  });

  it("samples that cannot be tested are refused and not given a p-value", () => {
    expect(() => welchT([1, 1], [2, 2])).toThrow("do not vary");
    expect(() => welchT([1], [2, 3])).toThrow("needs at least 2");
    expect(() => pairedT([1, 2], [1])).toThrow("baseline has 2");
    expect(() => mannWhitney([1, Number.NaN], [2])).toThrow("not a finite");
    expect(wilcoxonSignedRank([1, 2], [1, 2]).pValue).toBe(1);
  });
});

describe("multiple testing", () => {
  it("adjusted p-values agree with statsmodels, in the caller's order", () => {
    const { pValues, adjusted } = known;
    allNear(bonferroni(pValues), adjusted.bonferroni, 1e-12, "bonferroni");
    allNear(holm(pValues), adjusted.holm, 1e-12, "holm");
    allNear(benjaminiHochberg(pValues), adjusted.bh, 1e-12, "bh");
    allNear(benjaminiYekutieli(pValues), adjusted.by, 1e-12, "by");
    expect(holm([])).toHaveLength(0);
  });

  it("Romano-Wolf agrees with a direct version of the formulas", () => {
    const { observed, null: draws, adjusted } = known.romanoWolf;
    allNear(romanoWolf(observed, Matrix.fromRows(draws)), adjusted, 1e-12);
  });

  it("Romano-Wolf never ranks a weaker result above a stronger one", () => {
    // Alone, the second would get 1/5. The first cannot be beaten by it.
    const draws = Matrix.fromRows([
      [4, 0],
      [4, 0],
      [0, 0],
      [0, 0],
    ]);
    expect([...romanoWolf([3, 2], draws)]).toEqual([3 / 5, 3 / 5]);
  });

  it("Romano-Wolf keeps the familywise rate where Bonferroni wastes it", () => {
    // Ten statistics that are nearly copies of one another.
    const prng = new Prng(7);
    const copies = (): number[] => {
      const common = prng.normal();
      return Array.from({ length: 10 }, () => common + 0.1 * prng.normal());
    };
    let step = 0;
    let bonferroniHits = 0;
    const runs = 1500;
    for (let run = 0; run < runs; run += 1) {
      const observed = copies();
      const rows = Array.from({ length: 199 }, copies);
      const adjusted = romanoWolf(observed, Matrix.fromRows(rows));
      if (Math.min(...adjusted) <= 0.1) step += 1;
      const raw = observed.map((z) => normal(0, Math.sqrt(1.01)).sf(z));
      if (Math.min(...bonferroni(raw)) <= 0.1) bonferroniHits += 1;
    }
    const slack = 4 * Math.sqrt((0.1 * 0.9) / runs);
    expect(Math.abs(step / runs - 0.1)).toBeLessThan(slack);
    expect(bonferroniHits / runs).toBeLessThan(0.04);
  });

  it("a NaN draw is refused and does not read as significant", () => {
    const draws = new Matrix(3, 1, Float64Array.of(1, Number.NaN, 2));
    expect(() => romanoWolf([5], draws)).toThrow("not a finite");
  });
});

describe("goodness of fit", () => {
  it("the Kolmogorov distribution agrees with scipy at small and large n", () => {
    for (const [d, n, p] of known.ks.sf) {
      // Above n = 1000 and near the middle it is an approximation.
      const tolerance = n > 1000 && n * d * d <= 4 ? 1e-4 : 1e-10;
      near(kolmogorovSf(d, n), p, tolerance, `D = ${d}, n = ${n}`);
    }
  });

  it("the sample tests agree with scipy, and with a full listing under ties", () => {
    const one = kolmogorovSmirnov(known.a, normal(10, 2).cdf);
    allNear([one.statistic, one.pValue], known.ks.oneSample, 1e-10, "one");
    const two = kolmogorovSmirnovTwoSample(known.a, known.b);
    allNear([two.statistic, two.pValue], known.ks.twoSample, 1e-10, "two");
    const tied = kolmogorovSmirnovTwoSample(known.tiedA, known.tiedB);
    near(tied.statistic, known.ks.twoSampleTied.statistic, 1e-12, "tied");
    near(tied.pValue, known.ks.twoSampleTied.pValue, 1e-12, "tied p");
  });

  it("its p-values are uniform when the null holds", () => {
    const prng = new Prng(8);
    const { share, slack } = frequency(4000, () => {
      const sample = draws(30, () => prng.normal());
      return kolmogorovSmirnov(sample, normal().cdf).pValue <= 0.05;
    });
    expect(Math.abs(share - 0.05)).toBeLessThan(slack(0.05));
  });

  it("chi-square agrees with scipy and wants totals that match", () => {
    const [observed, expected, statistic, p] = known.chiSquare;
    const test = chiSquareFit(observed, expected);
    allNear([test.statistic, test.pValue], [statistic, p], 1e-12);
    expect(test.freedom).toBe(4);
    expect(() => chiSquareFit([5, 5], [4, 5])).toThrow("in total");
  });
});
