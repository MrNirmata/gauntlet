import { invalid, openUnit, wholeNumber } from "./check.ts";
import { betaDistribution, binomial, normalP } from "./distributions.ts";
import { binomialMass, normalQuantile } from "./special.ts";
import type { Alternative, Estimate, TestResult } from "./types.ts";

export type Count = {
  readonly successes: number;
  readonly trials: number;
};

export function checkCount(count: Count, name: string): Count {
  wholeNumber(count.trials, `${name}.trials`, 1);
  wholeNumber(count.successes, `${name}.successes`);
  if (count.successes > count.trials) {
    throw invalid(
      `${name} has ${count.successes} successes in ${count.trials} trials`,
    );
  }
  return count;
}

// Wilson's score interval (1927). It inverts the z test, stays inside [0, 1],
// and does not collapse to a point at 0 or n successes. Its coverage is the
// level on average over p, and can be a little under it at a given p.
export function wilson(count: Count, level = 0.95): Estimate {
  const { successes, trials } = checkCount(count, "count");
  const z = -normalQuantile((1 - openUnit(level, "level")) / 2);
  const square = z * z;
  const value = successes / trials;
  const centre = (successes + square / 2) / (trials + square);
  const reach =
    (z / (trials + square)) *
    Math.sqrt((successes * (trials - successes)) / trials + square / 4);
  return {
    value,
    low: successes === 0 ? 0 : Math.max(0, centre - reach),
    high: successes === trials ? 1 : Math.min(1, centre + reach),
    level,
    n: trials,
  };
}

// The exact interval (1934). Coverage is never under the level at any p, and
// the price is width: for a gate that has to hold at the worst p.
export function clopperPearson(count: Count, level = 0.95): Estimate {
  const { successes, trials } = checkCount(count, "count");
  const tail = (1 - openUnit(level, "level")) / 2;
  const failures = trials - successes;
  return {
    value: successes / trials,
    low:
      successes === 0
        ? 0
        : betaDistribution(successes, failures + 1).quantile(tail),
    high:
      failures === 0
        ? 1
        : betaDistribution(successes + 1, failures).upperQuantile(tail),
    level,
    n: trials,
  };
}

// candidate minus baseline, for two independent samples. Newcombe's method 10
// (1998): the distances from each rate to its Wilson limits, added in squares.
export function newcombe(
  baseline: Count,
  candidate: Count,
  level = 0.95,
): Estimate {
  const a = wilson(checkCount(baseline, "baseline"), level);
  const b = wilson(checkCount(candidate, "candidate"), level);
  const value = b.value - a.value;
  return {
    value,
    low: value - Math.hypot(b.value - b.low, a.high - a.value),
    high: value + Math.hypot(b.high - b.value, a.value - a.low),
    level,
    n: a.n + b.n,
  };
}

// The z test with the pooled rate. Its square is Pearson's chi-square on the
// 2 by 2 table. It is an approximation: with fewer than about five expected
// successes or failures in a group, use fisherExact.
export function twoProportionTest(
  baseline: Count,
  candidate: Count,
  alternative: Alternative = "two-sided",
): TestResult {
  const a = checkCount(baseline, "baseline");
  const b = checkCount(candidate, "candidate");
  const n = a.trials + b.trials;
  const successes = a.successes + b.successes;
  const pooled = successes / n;
  const gap = b.successes / b.trials - a.successes / a.trials;
  const error = Math.sqrt(
    pooled * (1 - pooled) * (1 / a.trials + 1 / b.trials),
  );
  // All passed or all failed on both sides: nothing speaks for a difference.
  const statistic = successes === 0 || successes === n ? 0 : gap / error;
  return {
    test: "two-proportion z",
    statistic,
    pValue: normalP(statistic, alternative),
    n,
  };
}

// A table counts as no more likely than the observed one within this factor.
// Two tables with the same probability differ in the last bits.
const SAME_PROBABILITY = 1 + 1e-7;

// Conditional on both margins. The two-sided p adds up every table that is no
// more likely than the observed one, as R and scipy do. The statistic is the
// sample odds ratio of the candidate against the baseline.
export function fisherExact(
  baseline: Count,
  candidate: Count,
  alternative: Alternative = "two-sided",
): TestResult {
  const a = checkCount(baseline, "baseline");
  const b = checkCount(candidate, "candidate");
  const n = a.trials + b.trials;
  const drawn = a.successes + b.successes;
  const p = drawn / n;
  const q = (n - drawn) / n;
  // Hypergeometric mass as a ratio of binomial ones, which Loader's form
  // keeps accurate for large tables.
  const whole = binomialMass(drawn, n, p, q);
  const mass = (k: number): number =>
    (binomialMass(k, b.trials, p, q) *
      binomialMass(drawn - k, a.trials, p, q)) /
    whole;
  const from = Math.max(0, drawn - a.trials);
  const to = Math.min(drawn, b.trials);
  const observed = mass(b.successes) * SAME_PROBABILITY;
  let pValue = 0;
  for (let k = from; k <= to; k += 1) {
    const counts =
      alternative === "greater"
        ? k >= b.successes
        : alternative === "less"
          ? k <= b.successes
          : mass(k) <= observed;
    if (counts) pValue += mass(k);
  }
  const wins = b.successes * (a.trials - a.successes);
  const losses = a.successes * (b.trials - b.successes);
  return {
    test: "Fisher exact",
    statistic: losses === 0 ? (wins === 0 ? 1 : Infinity) : wins / losses,
    pValue: Math.min(1, pValue),
    n,
  };
}

// The exact test for paired trials: the same task and seed under both agents.
// Pairs where both passed or both failed say nothing about which is better,
// so it takes the two kinds of disagreement. Under the null each is a fair
// coin. n is the number of disagreements.
export function mcnemarExact(
  onlyBaseline: number,
  onlyCandidate: number,
  alternative: Alternative = "two-sided",
): TestResult {
  wholeNumber(onlyBaseline, "onlyBaseline");
  wholeNumber(onlyCandidate, "onlyCandidate");
  const n = onlyBaseline + onlyCandidate;
  const coin = binomial(n, 0.5);
  const atLeast = coin.sf(onlyCandidate - 1);
  const atMost = coin.cdf(onlyCandidate);
  return {
    test: "McNemar exact",
    statistic: onlyCandidate,
    pValue:
      alternative === "greater"
        ? atLeast
        : alternative === "less"
          ? atMost
          : Math.min(1, 2 * Math.min(atLeast, atMost)),
    n,
  };
}
