import { GauntletError } from "../base/errors.ts";
import { invalid, openUnit, positive } from "./check.ts";
import { betaDistribution } from "./distributions.ts";
import { type Count, checkCount } from "./proportions.ts";
import { binomialMass, incompleteBeta, integratePeak } from "./special.ts";
import type { Estimate } from "./types.ts";

export type BetaShape = { readonly alpha: number; readonly beta: number };

// Jeffreys' prior: worth one trial, and an equal-tailed interval from it has
// close to its stated coverage.
export const JEFFREYS: BetaShape = { alpha: 0.5, beta: 0.5 };

export function posterior(
  count: Count,
  prior: BetaShape = JEFFREYS,
): BetaShape {
  checkCount(count, "count");
  return {
    alpha: positive(prior.alpha, "prior.alpha") + count.successes,
    beta: positive(prior.beta, "prior.beta") + count.trials - count.successes,
  };
}

export function credibleInterval(
  shape: BetaShape,
  level = 0.95,
): { readonly low: number; readonly high: number; readonly level: number } {
  const tail = (1 - openUnit(level, "level")) / 2;
  const distribution = betaDistribution(shape.alpha, shape.beta);
  return {
    low: distribution.quantile(tail),
    high: distribution.upperQuantile(tail),
    level,
  };
}

// P(candidate > baseline) for two independent beta posteriors, by quadrature
// of the density of one times the distribution function of the other. The two
// orders are integrated separately, so a probability of 1e-20 is that and not
// 1 minus something.
//
// It is not one minus a p-value and has no error rate. Two equal agents,
// looked at every 10 trials up to 1000, had one of them pass 0.95 at some look
// in 64% of simulated runs. To stop early use a confidence sequence.
export function probabilityGreater(
  baseline: BetaShape,
  candidate: BetaShape,
): { readonly greater: number; readonly less: number } {
  return {
    greater: chanceAbove(baseline, candidate),
    less: chanceAbove(candidate, baseline),
  };
}

function chanceAbove(under: BetaShape, over: BetaShape): number {
  const a = positive(over.alpha, "alpha");
  const b = positive(over.beta, "beta");
  const scale = (a * b) / (a + b);
  const centre = (shape: BetaShape): number =>
    Math.log(shape.alpha) - Math.log(shape.beta);
  const width = (shape: BetaShape): number =>
    Math.sqrt(1 / shape.alpha + 1 / shape.beta);
  // In the logit both factors are smooth on the scale of their own width.
  const step = Math.min(0.25, Math.min(width(under), width(over)) / 3);
  const ends = [centre(under), centre(over)];
  const total = integratePeak(
    (u) => {
      const x = 1 / (1 + Math.exp(-u));
      const y = 1 / (1 + Math.exp(u));
      return (
        scale *
        binomialMass(a, a + b, x, y) *
        incompleteBeta(under.alpha, under.beta, x, y).lower
      );
    },
    Math.min(...ends),
    Math.max(...ends),
    step,
  );
  return Math.min(1, total);
}

export type Shrinkage = {
  // The tasks show no difference beyond chance, or all passed, or all failed.
  // Then there is no spread to estimate, and each task gets the pooled rate.
  readonly pooled: boolean;
  // The distribution of pass rates over tasks. When pooled, the posterior of
  // the one common rate.
  readonly prior: BetaShape;
  // In the order given. value is the posterior mean, and the interval is
  // credible, not a confidence interval.
  readonly tasks: readonly Estimate[];
};

const SMALLEST_PRIOR = 0.01;
const PROFILE_POINTS = 48;
// The fit keeps one counter for each trial of the longest task.
const MOST_TRIALS = 1_000_000;

// Per-task pass rates pulled toward the mean of all tasks, more for tasks
// with fewer trials (empirical Bayes, beta-binomial). The best of fifty tasks
// with five trials each is mostly the luckiest, and this is the correction
// for that. The prior is fitted by maximum likelihood and then taken as known,
// so with few tasks the intervals are somewhat short.
export function shrinkRates(tasks: readonly Count[], level = 0.95): Shrinkage {
  openUnit(level, "level");
  if (tasks.length < 2) throw invalid("shrinkage needs at least two tasks");
  for (const [index, task] of tasks.entries()) {
    checkCount(task, `tasks[${index}]`);
    if (task.trials > MOST_TRIALS) {
      throw new GauntletError(
        "limit-exceeded",
        `tasks[${index}] has ${task.trials} trials, over ${MOST_TRIALS}`,
      );
    }
  }
  const likelihood = new BetaBinomial(tasks);
  const { successes, trials } = likelihood;
  const strength =
    successes === 0 || successes === trials ? undefined : likelihood.strength();
  // A prior worth more trials than were run is the likelihood saying there is
  // no spread at all.
  const pooled = strength === undefined;
  const prior = pooled
    ? posterior({ successes, trials })
    : likelihood.shape(strength);
  return {
    pooled,
    prior,
    tasks: tasks.map((task) => {
      const shape = pooled ? prior : posterior(task, prior);
      return {
        value: shape.alpha / (shape.alpha + shape.beta),
        ...credibleInterval(shape, level),
        n: task.trials,
      };
    }),
  };
}

class BetaBinomial {
  readonly successes: number;
  readonly trials: number;
  // How many tasks have more than i successes, failures, trials. With them
  // the likelihood is a sum over i and not over tasks.
  readonly #passes: readonly number[];
  readonly #fails: readonly number[];
  readonly #totals: readonly number[];

  constructor(tasks: readonly Count[]) {
    this.successes = tasks.reduce((sum, task) => sum + task.successes, 0);
    this.trials = tasks.reduce((sum, task) => sum + task.trials, 0);
    this.#passes = survivors(tasks.map((task) => task.successes));
    this.#fails = survivors(tasks.map((task) => task.trials - task.successes));
    this.#totals = survivors(tasks.map((task) => task.trials));
  }

  // The mean that fits best for this strength. The likelihood is concave in
  // it, so its slope crosses 0 once.
  shape(strength: number): BetaShape {
    let low = 0;
    let high = 1;
    for (let step = 0; step < 60; step += 1) {
      const mean = (low + high) / 2;
      const slope =
        sumOver(this.#passes, (i) => 1 / (mean * strength + i)) -
        sumOver(this.#fails, (i) => 1 / ((1 - mean) * strength + i));
      if (slope > 0) low = mean;
      else high = mean;
    }
    const mean = (low + high) / 2;
    return { alpha: mean * strength, beta: (1 - mean) * strength };
  }

  // alpha + beta that fits best, or undefined when it grows past the number
  // of trials.
  strength(): number | undefined {
    const profile = (logStrength: number): number => {
      const { alpha, beta } = this.shape(Math.exp(logStrength));
      return (
        sumOver(this.#passes, (i) => Math.log(alpha + i)) +
        sumOver(this.#fails, (i) => Math.log(beta + i)) -
        sumOver(this.#totals, (i) => Math.log(alpha + beta + i))
      );
    };
    const from = Math.log(SMALLEST_PRIOR);
    const step = (Math.log(this.trials) - from) / (PROFILE_POINTS - 1);
    const heights = Array.from({ length: PROFILE_POINTS }, (_, index) =>
      profile(from + index * step),
    );
    const best = heights.indexOf(Math.max(...heights));
    if (best === PROFILE_POINTS - 1) return undefined;
    // Golden section between the neighbours of the best point.
    const ratio = (Math.sqrt(5) - 1) / 2;
    let low = from + Math.max(0, best - 1) * step;
    let high = from + (best + 1) * step;
    let left = high - ratio * (high - low);
    let right = low + ratio * (high - low);
    let atLeft = profile(left);
    let atRight = profile(right);
    while (high - low > 1e-7) {
      if (atLeft >= atRight) {
        high = right;
        right = left;
        atRight = atLeft;
        left = high - ratio * (high - low);
        atLeft = profile(left);
      } else {
        low = left;
        left = right;
        atLeft = atRight;
        right = low + ratio * (high - low);
        atRight = profile(right);
      }
    }
    return Math.exp((low + high) / 2);
  }
}

function survivors(counts: readonly number[]): number[] {
  const result = new Array<number>(Math.max(...counts)).fill(0);
  for (const count of counts) {
    for (let i = 0; i < count; i += 1) result[i] = (result[i] as number) + 1;
  }
  return result;
}

function sumOver(
  weights: readonly number[],
  term: (i: number) => number,
): number {
  let sum = 0;
  weights.forEach((weight, i) => {
    sum += weight * term(i);
  });
  return sum;
}
