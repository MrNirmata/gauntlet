import type { Prng } from "../base/prng.ts";
import {
  finiteSeries,
  invalid,
  isConstant,
  openUnit,
  wholeNumber,
} from "./check.ts";
import {
  autocovariances,
  Moments,
  mean,
  quantileOfSorted,
} from "./describe.ts";
import { normalCdf, normalQuantile } from "./special.ts";
import type { Estimate, Series } from "./types.ts";

export type Statistic = (sample: Float64Array) => number;

export type BootstrapOptions = {
  readonly prng: Prng;
  readonly resamples?: number;
  readonly level?: number;
};

export type BootstrapEstimate = Estimate & {
  // The standard deviation of the statistic over the resamples.
  readonly standardError: number;
};

const DEFAULT_RESAMPLES = 9999;

function settings(options: BootstrapOptions): {
  readonly resamples: number;
  readonly level: number;
} {
  return {
    resamples: wholeNumber(
      options.resamples ?? DEFAULT_RESAMPLES,
      "resamples",
      100,
    ),
    level: openUnit(options.level ?? 0.95, "level"),
  };
}

function checkedStatistic(value: number): number {
  if (!Number.isFinite(value)) {
    throw invalid(`the statistic is ${value} on a resample`);
  }
  return value;
}

function percentileEstimate(
  value: number,
  replicates: Float64Array,
  n: number,
  level: number,
): BootstrapEstimate {
  const standardError = Moments.of(replicates).deviation;
  replicates.sort();
  const tail = (1 - level) / 2;
  return {
    value,
    low: quantileOfSorted(replicates, tail),
    high: quantileOfSorted(replicates, 1 - tail),
    level,
    n,
    standardError,
  };
}

// "percentile" reads the interval off the resampled statistics. "bca" also
// corrects for the bias and for a spread that changes with the value (Efron,
// 1987), which brings the coverage error from order 1/sqrt(n) to 1/n. Both
// need independent values, and neither invents tails the sample did not show:
// under about 20 values the intervals are too short.
export function bootstrap(
  values: Series,
  statistic: Statistic,
  options: BootstrapOptions & { readonly method?: "percentile" | "bca" },
): BootstrapEstimate {
  const data = finiteSeries(values, "values", 2);
  const { resamples, level } = settings(options);
  const n = data.length;
  const value = checkedStatistic(statistic(data));
  const replicates = new Float64Array(resamples);
  const sample = new Float64Array(n);
  for (let draw = 0; draw < resamples; draw += 1) {
    for (let index = 0; index < n; index += 1) {
      sample[index] = data[options.prng.int(n)] as number;
    }
    replicates[draw] = checkedStatistic(statistic(sample));
  }
  const plain = percentileEstimate(value, replicates, n, level);
  if (options.method === "percentile" || isConstant(replicates)) return plain;

  let below = 0;
  let equal = 0;
  for (const replicate of replicates) {
    if (replicate < value) below += 1;
    else if (replicate === value) equal += 1;
  }
  const share = (below + equal / 2) / resamples;
  if (share === 0 || share === 1) {
    throw invalid(
      "every resample falls on one side of the estimate, so BCa has no bias" +
        " correction for it",
    );
  }
  const bias = normalQuantile(share);
  const acceleration = jackknifeAcceleration(data, statistic);
  const adjusted = (tail: number): number => {
    const shifted = bias + normalQuantile(tail);
    return normalCdf(bias + shifted / (1 - acceleration * shifted));
  };
  const tail = (1 - level) / 2;
  return {
    ...plain,
    low: quantileOfSorted(replicates, adjusted(tail)),
    high: quantileOfSorted(replicates, adjusted(1 - tail)),
  };
}

function jackknifeAcceleration(
  data: Float64Array,
  statistic: Statistic,
): number {
  const n = data.length;
  const left = new Float64Array(n);
  const sample = data.slice(1);
  for (let out = 0; out < n; out += 1) {
    if (out > 0) sample[out - 1] = data[out - 1] as number;
    left[out] = checkedStatistic(statistic(sample));
  }
  const centre = mean(left);
  let squares = 0;
  let cubes = 0;
  for (const value of left) {
    const gap = centre - value;
    squares += gap * gap;
    cubes += gap * gap * gap;
  }
  return squares === 0 ? 0 : cubes / (6 * squares ** 1.5);
}

export type ClusterOptions = BootstrapOptions & {
  // "resample" draws tasks and then trials inside each drawn task. "keep"
  // takes the drawn task's trials as they are.
  readonly trials?: "resample" | "keep";
};

export type TaskPair = {
  readonly baseline: Series;
  readonly candidate: Series;
};

// The mean over tasks of the mean over a task's trials, so a task counts once
// however many trials it got.
//
// Trials of one task are alike. An interval that pools them as if they were
// independent is too short, by the square root of the design effect. What is
// drawn here is the task. Drawing the trials as well counts the noise inside a
// task a second time: the interval is a little wide with few trials per task
// and never short for that reason. "keep" is the tighter of the two (Davison
// and Hinkley, 1997, section 3.8). With under about 20 tasks both are short,
// because tasks are the sample.
export function clusterBootstrap(
  tasks: readonly Series[],
  options: ClusterOptions,
): BootstrapEstimate {
  const arms = tasks.map((task, index) => [
    finiteSeries(task, `tasks[${index}]`),
  ]);
  return clustered(arms, ([only]) => only as number, options);
}

// candidate minus baseline, with the same tasks drawn for both, so what makes
// a task hard cancels.
export function pairedClusterBootstrap(
  tasks: readonly TaskPair[],
  options: ClusterOptions,
): BootstrapEstimate {
  const arms = tasks.map((task, index) => [
    finiteSeries(task.baseline, `tasks[${index}].baseline`),
    finiteSeries(task.candidate, `tasks[${index}].candidate`),
  ]);
  return clustered(
    arms,
    ([baseline, candidate]) => (candidate as number) - (baseline as number),
    options,
  );
}

function clustered(
  tasks: readonly (readonly Float64Array[])[],
  combine: (means: readonly number[]) => number,
  options: ClusterOptions,
): BootstrapEstimate {
  const { resamples, level } = settings(options);
  const { prng } = options;
  const count = tasks.length;
  if (count < 2) throw invalid("a cluster bootstrap needs at least two tasks");
  const observed = tasks.map((arms) => combine(arms.map(mean)));
  const redraw = (trials: Float64Array): number => {
    let sum = 0;
    for (let k = 0; k < trials.length; k += 1) {
      sum += trials[prng.int(trials.length)] as number;
    }
    return sum / trials.length;
  };
  const replicates = new Float64Array(resamples);
  for (let draw = 0; draw < resamples; draw += 1) {
    let sum = 0;
    for (let k = 0; k < count; k += 1) {
      const task = prng.int(count);
      sum +=
        options.trials === "keep"
          ? (observed[task] as number)
          : combine((tasks[task] as readonly Float64Array[]).map(redraw));
    }
    replicates[draw] = sum / count;
  }
  return percentileEstimate(mean(observed), replicates, count, level);
}

// Politis and White's rule (2004) for the stationary bootstrap, with the
// constant corrected by Patton, Politis and White (2009). It is about 1 for
// independent values and grows with the memory of the series. The lag window
// and the cap follow the authors' own code.
export function optimalBlockLength(values: Series): number {
  const x = finiteSeries(values, "values", 20);
  if (isConstant(x)) return 1;
  const n = x.length;
  const run = Math.max(5, Math.floor(Math.log10(n)));
  const lastLag = Math.min(n - 2, Math.ceil(Math.sqrt(n)) + run);
  const covariances = autocovariances(x, lastLag);
  const centre = mean(x);
  const squares = x.map((value) => (value - centre) ** 2);
  const total = squares.reduce((sum, value) => sum + value, 0);
  const small = 2 * Math.sqrt(Math.log10(n) / n);

  // The first lag that starts a run of correlations too small to tell from 0.
  let start: number | undefined;
  let quiet = 0;
  let head = 0;
  let tail = 0;
  for (let lag = 0; lag < lastLag && start === undefined; lag += 1) {
    head += squares[lag] as number;
    tail += squares[n - 1 - lag] as number;
    // The authors scale by the two overlapping parts, each one value short.
    const scale = Math.sqrt((total - head) * (total - tail));
    const size = Math.abs((covariances[lag] as number) * n) / scale;
    quiet = size < small ? quiet + 1 : 0;
    if (quiet === run) start = lag - run + 1;
  }
  const window =
    start === undefined ? lastLag : Math.min(lastLag, 2 * Math.max(start, 1));
  let slope = 0;
  let spectrum = covariances[0] as number;
  for (let lag = 1; lag <= window; lag += 1) {
    const share = lag / window;
    const weight = share <= 0.5 ? 1 : 2 * (1 - share);
    const covariance = covariances[lag] as number;
    slope += 2 * weight * lag * covariance;
    spectrum += 2 * weight * covariance;
  }
  const cap = Math.ceil(Math.min(3 * Math.sqrt(n), n / 3));
  const length = Math.cbrt((slope / spectrum) ** 2 * n);
  // A spectrum estimate of 0 says nothing about the memory. The cap is the
  // safe answer.
  return Number.isFinite(length) ? Math.min(cap, Math.max(1, length)) : cap;
}

// One draw of the stationary bootstrap of Politis and Romano (1994): blocks of
// geometric length with this mean, wrapping round the end. Written into
// `into`, whose length is that of the series.
export function stationaryIndices(
  into: Uint32Array,
  meanBlock: number,
  prng: Prng,
): void {
  if (!(meanBlock >= 1)) {
    throw invalid(`a mean block of ${meanBlock} is under 1`);
  }
  const n = into.length;
  const restart = 1 / meanBlock;
  let at = 0;
  for (let t = 0; t < n; t += 1) {
    at = t === 0 || prng.chance(restart) ? prng.int(n) : (at + 1) % n;
    into[t] = at;
  }
}

// A percentile interval for a statistic of a time series. The series has to be
// stationary: resampling blocks from two regimes describes neither.
export function stationaryBootstrap(
  values: Series,
  statistic: Statistic,
  options: BootstrapOptions & { readonly meanBlock?: number },
): BootstrapEstimate & { readonly meanBlock: number } {
  const data = finiteSeries(values, "values", 2);
  const { resamples, level } = settings(options);
  const meanBlock = options.meanBlock ?? optimalBlockLength(data);
  const indices = new Uint32Array(data.length);
  const sample = new Float64Array(data.length);
  const replicates = new Float64Array(resamples);
  for (let draw = 0; draw < resamples; draw += 1) {
    stationaryIndices(indices, meanBlock, options.prng);
    for (let t = 0; t < data.length; t += 1) {
      sample[t] = data[indices[t] as number] as number;
    }
    replicates[draw] = checkedStatistic(statistic(sample));
  }
  const value = checkedStatistic(statistic(data));
  return {
    ...percentileEstimate(value, replicates, data.length, level),
    meanBlock,
  };
}
