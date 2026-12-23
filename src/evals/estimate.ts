import { GauntletError } from "../base/errors.ts";
import type { Prng } from "../base/prng.ts";
import {
  type Estimate,
  type Interval,
  normalQuantile,
  pairedClusterBootstrap,
  studentT,
  type TaskPair,
} from "../stats/index.ts";

// What an interval speaks about. "suite" is these tasks, run again. "tasks"
// is other tasks of the same kind, of which these are a sample. The second is
// wider, and more trials of the same tasks do not make up for few tasks.
export type Over = "tasks" | "suite";

// Results of one task: 0 or 1 for a pass rate.
export type TaskValues = readonly number[];

const zOf = (level: number): number => normalQuantile((1 + level) / 2);

// The interval of Wilson for a share of n trials, where n need not be whole.
export function shareInterval(
  share: number,
  n: number,
  level: number,
): Estimate {
  const z2 = zOf(level) ** 2;
  const middle = (share + z2 / (2 * n)) / (1 + z2 / n);
  const half =
    Math.sqrt((z2 * share * (1 - share)) / n + z2 ** 2 / (4 * n * n)) /
    (1 + z2 / n);
  return {
    value: share,
    // Rounding would leave 1 - 1e-17 where the bound is 1.
    low: share === 0 ? 0 : Math.max(0, middle - half),
    high: share === 1 ? 1 : Math.min(1, middle + half),
    level,
    n,
  };
}

type Spread = {
  readonly count: number;
  readonly mean: number;
  // Of the means of the tasks. It holds the noise of the trials too.
  readonly between: number;
  // Trials that would say as much if no two were of one task.
  readonly independent: number;
};

function spreadOf(tasks: readonly TaskValues[]): Spread {
  if (tasks.length === 0 || tasks.some((task) => task.length === 0)) {
    throw new GauntletError(
      "invalid-argument",
      "a rate needs a task, and each task a trial",
    );
  }
  const means = tasks.map(meanOf);
  const count = tasks.length;
  const mean = meanOf(means);
  return {
    count,
    mean,
    between:
      count === 1
        ? 0
        : means.reduce((sum, value) => sum + (value - mean) ** 2, 0) /
          (count - 1),
    independent:
      count ** 2 / tasks.reduce((sum, task) => sum + 1 / task.length, 0),
  };
}

function meanOf(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

// The mean of the pass rates of the tasks. Every task weighs the same, however
// often it was run.
export function rateEstimate(
  tasks: readonly TaskValues[],
  over: Over,
  level: number,
): Estimate {
  const spread = spreadOf(tasks);
  return over === "suite"
    ? shareInterval(spread.mean, spread.independent, level)
    : rateOverTasks(spread, level);
}

// A Wilson interval on the number of independent trials that would have had
// the same variance as these clustered ones, and with the t quantile, because
// that variance is itself an estimate from few tasks.
function rateOverTasks(spread: Spread, level: number): Estimate {
  const { count, mean, between, independent } = spread;
  // One task says nothing about how tasks differ.
  if (count === 1) return shareInterval(mean, 1, level);
  const shrink =
    (zOf(level) / studentT(count - 1).quantile((1 + level) / 2)) ** 2;
  const effective =
    between === 0
      ? independent
      : Math.min(
          independent,
          ((mean * (1 - mean)) / (between / count)) * shrink,
        );
  const found = shareInterval(mean, Math.max(effective, 1), level);
  // Tasks that all pass have no variance to estimate, and what is known then
  // is that so many tasks passed. No mixed result may claim more than that.
  const best = shareInterval(1, count, level).low;
  const worst = shareInterval(0, count, level).high;
  return {
    ...found,
    low: Math.min(found.low, best),
    high: Math.max(found.high, worst),
  };
}

// A mean of amounts that have no upper bound, such as a cost. undefined when
// the data cannot say how much it varies.
export function amountEstimate(
  tasks: readonly TaskValues[],
  over: Over,
  level: number,
): Estimate | undefined {
  const { count, mean, between } = spreadOf(tasks);
  const n = tasks.reduce((sum, task) => sum + task.length, 0);
  let variance: number;
  let freedom: number;
  if (over === "tasks") {
    variance = between / count;
    freedom = count - 1;
  } else {
    freedom = n - count;
    // A task with one trial would add no variance and pass as exact.
    if (tasks.some((task) => task.length < 2)) return undefined;
    variance =
      tasks.reduce((sum, task) => {
        const own = meanOf(task);
        const squares = task.reduce((s, value) => s + (value - own) ** 2, 0);
        return sum + squares / (task.length - 1) / task.length;
      }, 0) /
      count ** 2;
  }
  if (freedom < 1) return undefined;
  const half =
    studentT(freedom).quantile((1 + level) / 2) * Math.sqrt(variance);
  return { value: mean, low: mean - half, high: mean + half, level, n };
}

export type Pairs = {
  readonly tasks: readonly TaskPair[];
  // Trials that only one of the two passed.
  readonly onlyBaseline: number;
  readonly onlyCandidate: number;
  readonly count: number;
};

export type Difference = Estimate & { readonly standardError: number };

// Candidate minus baseline.
export function differenceEstimate(
  pairs: Pairs,
  over: Over,
  level: number,
  prng: Prng,
): Difference {
  return over === "suite"
    ? differenceOverSuite(pairs, level)
    : differenceOverTasks(pairs, level, prng);
}

const RESAMPLES = 4000;

function differenceOverTasks(
  { tasks }: Pairs,
  level: number,
  prng: Prng,
): Difference {
  const count = tasks.length;
  const z = zOf(level);
  if (count < 2) {
    const value = meanOf(
      tasks.map(
        ({ baseline, candidate }) =>
          meanOf([...candidate]) - meanOf([...baseline]),
      ),
    );
    return { value, low: -1, high: 1, level, n: count, standardError: 1 };
  }
  // A resample of tasks brings the noise of their trials with it. To draw
  // the trials again as well would count that noise twice.
  const found = pairedClusterBootstrap(tasks, {
    prng,
    level,
    resamples: RESAMPLES,
    trials: "keep",
  });
  // The bootstrap takes the spread of the sample for the spread of the
  // population, which is too narrow with few tasks.
  const widen =
    (studentT(count - 1).quantile((1 + level) / 2) / z) *
    Math.sqrt(count / (count - 1));
  // Tasks that all came out the same do not show that no task would differ.
  // The floor is the upper bound of Wilson for none of that many tasks.
  const floor = z ** 2 / (count + z ** 2);
  const { value } = found;
  return {
    value,
    low: Math.max(-1, value - Math.max(floor, (value - found.low) * widen)),
    high: Math.min(1, value + Math.max(floor, (found.high - value) * widen)),
    level,
    n: count,
    standardError: Math.max(found.standardError * widen, floor / z),
  };
}

function differenceOverSuite(pairs: Pairs, level: number): Difference {
  const { onlyBaseline, onlyCandidate, count } = pairs;
  const interval = tango(onlyCandidate, onlyBaseline, count, level);
  return {
    ...interval,
    value: (onlyCandidate - onlyBaseline) / count,
    n: count,
    standardError: (interval.high - interval.low) / (2 * zOf(level)),
  };
}

// The score interval of Tango (1998) for the difference of two paired shares:
// all differences that a score test does not reject. Unlike the one of Wald
// it does not shrink to a point when no pair differs.
export function tango(
  up: number,
  down: number,
  n: number,
  level: number,
): Interval {
  const z = zOf(level);
  const score = (difference: number): number => {
    const a = 2 * n;
    const b = -up - down + (2 * n - up + down) * difference;
    const c = -down * difference * (1 - difference);
    const q = (Math.sqrt(Math.max(0, b * b - 4 * a * c)) - b) / (2 * a);
    const variance = n * (2 * q + difference * (1 - difference));
    const distance = up - down - n * difference;
    if (distance === 0) return 0;
    return variance <= 0
      ? Math.sign(distance) * Number.POSITIVE_INFINITY
      : distance / Math.sqrt(variance);
  };
  // The score falls as the difference grows.
  const solve = (target: number): number => {
    let low = -1;
    let high = 1;
    for (let step = 0; step < 60; step += 1) {
      const middle = (low + high) / 2;
      if (score(middle) > target) low = middle;
      else high = middle;
    }
    return (low + high) / 2;
  };
  return { low: solve(z), high: solve(-z), level };
}

const POWER = 0.8;

// The smallest true difference that a comparison like this one finds four
// times out of five. Undefined when even the largest is found less often.
export function detectable(
  pairs: Pairs,
  difference: Difference,
  alpha: number,
): number | undefined {
  const zAlpha = normalQuantile(1 - alpha / 2);
  const zPower = normalQuantile(POWER);
  const { count, onlyBaseline, onlyCandidate } = pairs;
  const discordant = (onlyBaseline + onlyCandidate) / count;
  // Connor (1987), for McNemar. A difference of d needs a share d of pairs
  // that differ, also where none did here.
  const found = (d: number): boolean => {
    const share = Math.max(discordant, d);
    return (
      Math.sqrt(count) * d >=
      zAlpha * Math.sqrt(share) + zPower * Math.sqrt(share - d * d)
    );
  };
  const half = Math.max(
    difference.high - difference.value,
    difference.value - difference.low,
  );
  const overTasks = half + zPower * difference.standardError;
  if (!found(1) || overTasks > 1) return undefined;
  let low = 0;
  let high = 1;
  for (let step = 0; step < 40; step += 1) {
    const middle = (low + high) / 2;
    if (found(middle)) high = middle;
    else low = middle;
  }
  return Math.max(high, overTasks);
}

// Trials or tasks that would settle whether a rate is above a target, if the
// tasks went on as they did here.
export type Needed = {
  readonly trialsPerTask?: number;
  readonly tasks?: number;
};

const MOST_TRIALS = 1000;
const MOST_TASKS = 100_000;

export function neededForRate(
  tasks: readonly TaskValues[],
  target: number,
  over: Over,
  level: number,
): Needed {
  const { count, mean, between, independent } = spreadOf(tasks);
  if (mean === target) return {};
  const each = independent / count;
  // What the means of the tasks would vary with endless trials.
  const within = tasks.reduce((sum, task) => {
    const own = meanOf(task);
    return sum + (own * (1 - own)) / Math.max(1, task.length - 1);
  }, 0);
  const lasting = Math.max(0, between - within / count);
  const settles = (trials: number, wide: number): boolean => {
    const { low, high } =
      over === "suite"
        ? shareInterval(mean, trials * wide, level)
        : rateOverTasks(
            {
              count: wide,
              mean,
              between: lasting + ((between - lasting) * each) / trials,
              independent: trials * wide,
            },
            level,
          );
    return low >= target || high < target;
  };
  const trials = firstWhere(Math.ceil(each), MOST_TRIALS, (value) =>
    settles(value, count),
  );
  const wide = firstWhere(count, MOST_TASKS, (value) => settles(each, value));
  return {
    ...(trials === undefined ? {} : { trialsPerTask: trials }),
    ...(wide === undefined || over === "suite" ? {} : { tasks: wide }),
  };
}

export function firstWhere(
  from: number,
  to: number,
  holds: (value: number) => boolean,
): number | undefined {
  if (from > to || !holds(to)) return undefined;
  let low = from;
  let high = to;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (holds(middle)) high = middle;
    else low = middle + 1;
  }
  return low;
}
