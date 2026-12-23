import type { Prng } from "../base/prng.ts";
import {
  finiteSeries,
  invalid,
  isRounding,
  largestSize,
  openUnit,
  sameLength,
  wholeNumber,
} from "./check.ts";
import { Moments, mean, rank } from "./describe.ts";
import { normalP, studentT, symmetricP } from "./distributions.ts";
import { logGamma } from "./special.ts";
import type { Alternative, Estimate, Series, TestResult } from "./types.ts";

export type MeanTest = TestResult & {
  readonly freedom: number;
  // candidate minus baseline, with a two-sided interval.
  readonly difference: Estimate;
};

function meanTest(
  test: string,
  value: number,
  error: number,
  size: number,
  freedom: number,
  n: number,
  alternative: Alternative,
  level: number,
): MeanTest {
  openUnit(level, "level");
  if (isRounding(error, size)) {
    throw invalid(
      `${test}: the values do not vary, so the test has no yardstick`,
    );
  }
  const t = studentT(freedom);
  const statistic = value / error;
  const reach = t.upperQuantile((1 - level) / 2) * error;
  return {
    test,
    statistic,
    pValue: symmetricP(t, statistic, alternative),
    n,
    freedom,
    difference: { value, low: value - reach, high: value + reach, level, n },
  };
}

export type MeanTestOptions = {
  readonly alternative?: Alternative;
  readonly level?: number;
};

// Two independent samples whose variances may differ. It assumes the values
// within a sample are independent: trials of one task are not, once tasks
// differ. For those, average per task and use pairedT, or clusterBootstrap.
export function welchT(
  baseline: Series,
  candidate: Series,
  options: MeanTestOptions = {},
): MeanTest {
  const a = Moments.of(finiteSeries(baseline, "baseline", 2));
  const b = Moments.of(finiteSeries(candidate, "candidate", 2));
  const partA = a.variance / a.count;
  const partB = b.variance / b.count;
  const freedom =
    (partA + partB) ** 2 /
    (partA ** 2 / (a.count - 1) + partB ** 2 / (b.count - 1));
  return meanTest(
    "Welch t",
    b.mean - a.mean,
    Math.sqrt(partA + partB),
    Math.max(Math.abs(a.mean), Math.abs(b.mean)),
    freedom,
    a.count + b.count,
    options.alternative ?? "two-sided",
    options.level ?? 0.95,
  );
}

type Gaps = {
  readonly gaps: Float64Array;
  // The largest value that went into them, which sets how far off they are.
  readonly size: number;
};

function differences(baseline: Series, candidate: Series): Gaps {
  sameLength(baseline, candidate, "baseline", "candidate");
  const a = finiteSeries(baseline, "baseline");
  const b = finiteSeries(candidate, "candidate");
  return {
    gaps: b.map((value, index) => value - (a[index] as number)),
    size: Math.max(largestSize(a), largestSize(b)),
  };
}

export function pairedT(
  baseline: Series,
  candidate: Series,
  options: MeanTestOptions = {},
): MeanTest {
  const { gaps, size } = differences(baseline, candidate);
  if (gaps.length < 2) throw invalid("a paired t test needs two pairs");
  const moments = Moments.of(gaps);
  return meanTest(
    "paired t",
    moments.mean,
    moments.standardError,
    size,
    moments.count - 1,
    moments.count,
    options.alternative ?? "two-sided",
    options.level ?? 0.95,
  );
}

export type RankTest = TestResult & { readonly exact: boolean };

// Up to this many values the null distribution is counted out. The cost grows
// with the fourth power of it, and is a few milliseconds here.
export const EXACT_RANK_LIMIT = 50;

function tailP(
  atMost: number,
  atLeast: number,
  alternative: Alternative,
): number {
  if (alternative === "greater") return Math.min(1, atLeast);
  if (alternative === "less") return Math.min(1, atMost);
  return Math.min(1, 2 * Math.min(atMost, atLeast));
}

// The statistic is U for the candidate: the pairs in which it is larger, ties
// counted half. statistic / (n * m) estimates P(candidate > baseline).
//
// The exact distribution is the permutation distribution of the midranks that
// were seen, so it is right with ties too (the shift algorithm of Streitberg
// and Rohmel, 1986). Above the limit: a normal approximation with the tie
// and continuity corrections.
export function mannWhitney(
  baseline: Series,
  candidate: Series,
  alternative: Alternative = "two-sided",
): RankTest {
  const a = finiteSeries(baseline, "baseline");
  const b = finiteSeries(candidate, "candidate");
  const n = a.length + b.length;
  const pooled = new Float64Array(n);
  pooled.set(a);
  pooled.set(b, a.length);
  const { ranks, tieTerm } = rank(pooled);
  let sum = 0;
  for (let index = a.length; index < n; index += 1) {
    sum += ranks[index] as number;
  }
  const statistic = sum - (b.length * (b.length + 1)) / 2;
  const test = "Mann-Whitney U";
  if (n <= EXACT_RANK_LIMIT) {
    const { atMost, atLeast } = rankSumTails(ranks, b.length, sum);
    const pValue = tailP(atMost, atLeast, alternative);
    return { test, statistic, pValue, n, exact: true };
  }
  const centre = (a.length * b.length) / 2;
  const spread =
    ((a.length * b.length) / 12) * (n + 1 - tieTerm / (n * (n - 1)));
  const pValue = continuityP(statistic - centre, spread, alternative);
  return { test, statistic, pValue, n, exact: false };
}

function continuityP(
  gap: number,
  spread: number,
  alternative: Alternative,
): number {
  if (spread <= 0) return 1;
  const z = (shift: number): number => (gap + shift) / Math.sqrt(spread);
  if (alternative === "greater") return normalP(z(-0.5), "greater");
  if (alternative === "less") return normalP(z(0.5), "less");
  return Math.min(
    1,
    2 * normalP((Math.abs(gap) - 0.5) / Math.sqrt(spread), "greater"),
  );
}

// Tails of the sum of `size` of the ranks chosen at random. Midranks are
// multiples of a half, so doubled they are whole numbers.
function rankSumTails(
  ranks: Float64Array,
  size: number,
  observed: number,
): { readonly atMost: number; readonly atLeast: number } {
  const doubled = Array.from(ranks, (value) => Math.round(2 * value));
  const top = doubled.reduce((sum, value) => sum + value, 0);
  const width = top + 1;
  // ways[count * width + sum]
  const ways = new Float64Array((size + 1) * width);
  ways[0] = 1;
  let seen = 0;
  for (const value of doubled) {
    seen += 1;
    for (let count = Math.min(size, seen); count >= 1; count -= 1) {
      const row = count * width;
      const before = row - width;
      for (let sum = top; sum >= value; sum -= 1) {
        const more = ways[before + sum - value] as number;
        if (more !== 0) ways[row + sum] = (ways[row + sum] as number) + more;
      }
    }
  }
  return tailsOf(ways.subarray(size * width), Math.round(2 * observed));
}

function tailsOf(
  weights: Float64Array,
  observed: number,
): { readonly atMost: number; readonly atLeast: number } {
  let below = 0;
  let above = 0;
  weights.forEach((weight, sum) => {
    if (sum < observed) below += weight;
    if (sum > observed) above += weight;
  });
  const at = weights[observed] as number;
  const total = below + at + above;
  return { atMost: (below + at) / total, atLeast: (above + at) / total };
}

// 0.7 - 0.6 and 0.2 - 0.1 are different doubles. Ranked as they come, pass
// rates that tie on paper would be put in an order that rounding chose.
function withTies({ gaps, size }: Gaps): Float64Array {
  if (size === 0) return gaps;
  const unit = size * 2 ** -40;
  return gaps.map((gap) => Math.round(gap / unit) * unit);
}

// The statistic is the rank sum of the pairs in which the candidate is
// larger. Pairs with no difference are dropped, as Wilcoxon did, and n counts
// the rest. It assumes the differences are symmetric around their centre; if
// that is in doubt the sign test (mcnemarExact on wins and losses) is not.
export function wilcoxonSignedRank(
  baseline: Series,
  candidate: Series,
  alternative: Alternative = "two-sided",
): RankTest {
  const gaps = withTies(differences(baseline, candidate)).filter(
    (gap) => gap !== 0,
  );
  const n = gaps.length;
  const test = "Wilcoxon signed rank";
  if (n === 0) return { test, statistic: 0, pValue: 1, n, exact: true };
  const { ranks, tieTerm } = rank(gaps.map(Math.abs));
  let statistic = 0;
  gaps.forEach((gap, index) => {
    if (gap > 0) statistic += ranks[index] as number;
  });
  if (n <= EXACT_RANK_LIMIT) {
    const doubled = Array.from(ranks, (value) => Math.round(2 * value));
    const top = doubled.reduce((sum, value) => sum + value, 0);
    const ways = new Float64Array(top + 1);
    ways[0] = 1;
    for (const value of doubled) {
      for (let sum = top; sum >= value; sum -= 1) {
        ways[sum] = (ways[sum] as number) + (ways[sum - value] as number);
      }
    }
    const { atMost, atLeast } = tailsOf(ways, Math.round(2 * statistic));
    const pValue = tailP(atMost, atLeast, alternative);
    return { test, statistic, pValue, n, exact: true };
  }
  const spread = (n * (n + 1) * (2 * n + 1)) / 24 - tieTerm / 48;
  const gap = statistic - (n * (n + 1)) / 4;
  const pValue = continuityP(gap, spread, alternative);
  return { test, statistic, pValue, n, exact: false };
}

export type PermutationOptions = {
  readonly alternative?: Alternative;
  // When there are no more relabelings than this, all of them are tried and
  // the p-value is exact. Otherwise this many are drawn.
  readonly resamples?: number;
  readonly prng: Prng;
};

const DEFAULT_RESAMPLES = 9999;

// Counts relabelings at least as extreme as the data. With random ones the
// data counts as one of them (Phipson and Smyth, 2010): a p-value of 0 from
// a finite number of draws would be a claim nothing supports.
class ExtremeCount {
  readonly #observed: number;
  readonly #slack: number;
  #atMost = 0;
  #atLeast = 0;
  #total = 0;

  constructor(observed: number) {
    this.#observed = observed;
    // The same relabeling summed in another order differs in the last bits.
    this.#slack = 1e-12 * Math.abs(observed);
  }

  add(value: number): void {
    this.#total += 1;
    if (value <= this.#observed + this.#slack) this.#atMost += 1;
    if (value >= this.#observed - this.#slack) this.#atLeast += 1;
  }

  pValue(alternative: Alternative, exact: boolean): number {
    const extra = exact ? 0 : 1;
    const total = this.#total + extra;
    return tailP(
      (this.#atMost + extra) / total,
      (this.#atLeast + extra) / total,
      alternative,
    );
  }
}

const differenceOfMeans = (a: Float64Array, b: Float64Array): number =>
  mean(b) - mean(a);

// Two independent samples, relabeled. It tests that the two distributions are
// the same. A difference in spread alone can make it reject, even with equal
// means, when the groups differ in size.
export function permutationTest(
  baseline: Series,
  candidate: Series,
  options: PermutationOptions & {
    readonly statistic?: (
      baseline: Float64Array,
      candidate: Float64Array,
    ) => number;
  },
): RankTest {
  const a = finiteSeries(baseline, "baseline");
  const b = finiteSeries(candidate, "candidate");
  const statistic = options.statistic ?? differenceOfMeans;
  const resamples = wholeNumber(
    options.resamples ?? DEFAULT_RESAMPLES,
    "resamples",
    1,
  );
  const n = a.length + b.length;
  const pooled = new Float64Array(n);
  pooled.set(a);
  pooled.set(b, a.length);
  const observed = statistic(a, b);
  const count = new ExtremeCount(observed);
  const left = new Float64Array(a.length);
  const right = new Float64Array(b.length);
  const combinations = Math.round(
    Math.exp(logGamma(n + 1) - logGamma(a.length + 1) - logGamma(b.length + 1)),
  );
  const exact = combinations <= resamples;
  if (exact) {
    const chosen = Array.from({ length: a.length }, (_, index) => index);
    do {
      let next = 0;
      let other = 0;
      for (let index = 0; index < n; index += 1) {
        const value = pooled[index] as number;
        if (chosen[next] === index) {
          left[next] = value;
          next += 1;
        } else {
          right[other] = value;
          other += 1;
        }
      }
      count.add(statistic(left, right));
    } while (nextCombination(chosen, n));
  } else {
    for (let draw = 0; draw < resamples; draw += 1) {
      // The first a.length places of a Fisher-Yates shuffle are all that is
      // needed.
      for (let index = 0; index < a.length; index += 1) {
        const other = index + options.prng.int(n - index);
        const held = pooled[index] as number;
        pooled[index] = pooled[other] as number;
        pooled[other] = held;
      }
      left.set(pooled.subarray(0, a.length));
      right.set(pooled.subarray(a.length));
      count.add(statistic(left, right));
    }
  }
  return {
    test: "permutation",
    statistic: observed,
    pValue: count.pValue(options.alternative ?? "two-sided", exact),
    n,
    exact,
  };
}

// Steps through the k-subsets of 0..n-1 in lexicographic order.
export function nextCombination(chosen: number[], n: number): boolean {
  const k = chosen.length;
  for (let index = k - 1; index >= 0; index -= 1) {
    const value = chosen[index] as number;
    if (value < n - k + index) {
      for (let at = index; at < k; at += 1) chosen[at] = value + 1 + at - index;
      return true;
    }
  }
  return false;
}

// Pairs, with the sign of each difference flipped at random. The statistic is
// the mean difference. For trials nested in tasks, a pair is a task and its
// two values are the pass rates, not the single trials.
export function pairedPermutationTest(
  baseline: Series,
  candidate: Series,
  options: PermutationOptions,
): RankTest {
  const { gaps } = differences(baseline, candidate);
  const n = gaps.length;
  if (n === 0) throw invalid("no pairs to compare");
  const resamples = wholeNumber(
    options.resamples ?? DEFAULT_RESAMPLES,
    "resamples",
    1,
  );
  const observed = mean(gaps);
  const count = new ExtremeCount(observed);
  const exact = 2 ** n <= resamples;
  const draws = exact ? 2 ** n : resamples;
  for (let draw = 0; draw < draws; draw += 1) {
    let sum = 0;
    let bits = draw;
    for (let index = 0; index < n; index += 1) {
      if (!exact && index % 32 === 0) bits = options.prng.uint32();
      sum +=
        (bits & 1) === 1 ? -(gaps[index] as number) : (gaps[index] as number);
      bits >>>= 1;
    }
    count.add(sum / n);
  }
  return {
    test: "paired permutation",
    statistic: observed,
    pValue: count.pValue(options.alternative ?? "two-sided", exact),
    n,
    exact,
  };
}
