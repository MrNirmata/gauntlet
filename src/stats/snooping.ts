import type { Prng } from "../base/prng.ts";
import { optimalBlockLength, stationaryIndices } from "./bootstrap.ts";
import { finiteSeries, invalid, isRounding, wholeNumber } from "./check.ts";
import { rank } from "./describe.ts";
import { nextCombination } from "./location.ts";
import { Matrix } from "./matrix.ts";
import type { TestResult } from "./types.ts";

export type OverfittingEstimate = {
  // The share of splits in which the best strategy of one half is in the lower
  // half of the ranking on the other. Near 0.5 or more, choosing by backtest
  // is no better than choosing by lot.
  readonly probability: number;
  // The logit of the winner's rank out of sample, one per split.
  readonly logits: Float64Array;
  // The share of splits in which the winner lost money out of sample.
  readonly lossProbability: number;
  readonly splits: number;
  // Rows used. The oldest ones are dropped when the blocks do not divide them.
  readonly rows: number;
};

// 20 blocks are 184756 splits. The paper uses 16.
const MOST_BLOCKS = 20;

// Combinatorially symmetric cross-validation (Bailey, Borwein, Lopez de Prado
// and Zhu, 2017). One row per period and one column per configuration, every
// configuration that was tried. It measures the choosing and not any one
// strategy: a grid of equally good strategies also gives about 0.5.
export function backtestOverfitting(
  returns: Matrix,
  blocks = 16,
): OverfittingEstimate {
  finiteSeries(returns.data, "returns");
  const strategies = returns.columns;
  if (strategies < 2) throw invalid("overfitting needs two configurations");
  wholeNumber(blocks, "blocks", 2);
  if (blocks % 2 !== 0 || blocks > MOST_BLOCKS) {
    throw invalid(`blocks is ${blocks}, not an even number to ${MOST_BLOCKS}`);
  }
  const size = Math.floor(returns.rows / blocks);
  if (size * blocks < 4 || size < 1) {
    throw invalid(`${returns.rows} periods in ${blocks} blocks`);
  }
  const dropped = returns.rows - size * blocks;
  // Sums and sums of squares per block. A split is then a few additions and
  // not another pass over the data.
  const sums = new Matrix(blocks, strategies);
  const squares = new Matrix(blocks, strategies);
  for (let block = 0; block < blocks; block += 1) {
    for (let k = 0; k < strategies; k += 1) {
      let sum = 0;
      let square = 0;
      for (let row = 0; row < size; row += 1) {
        const value = returns.get(dropped + block * size + row, k);
        sum += value;
        square += value * value;
      }
      sums.set(block, k, sum);
      squares.set(block, k, square);
    }
  }
  const half = (size * blocks) / 2;
  const sharpes = (chosen: ReadonlySet<number>, inside: boolean) => {
    const result = new Float64Array(strategies);
    for (let k = 0; k < strategies; k += 1) {
      let sum = 0;
      let square = 0;
      for (let block = 0; block < blocks; block += 1) {
        if (chosen.has(block) !== inside) continue;
        sum += sums.get(block, k);
        square += squares.get(block, k);
      }
      const centre = sum / half;
      const spread = square / half - centre * centre;
      // A configuration that did not trade in this half has no returns and no
      // risk. It neither wins nor loses.
      result[k] =
        spread > 1e-14 * (square / half) ? centre / Math.sqrt(spread) : 0;
    }
    return result;
  };
  const logits: number[] = [];
  let losses = 0;
  let low = 0;
  const chosen = Array.from({ length: blocks / 2 }, (_, index) => index);
  do {
    const training = new Set(chosen);
    const inSample = sharpes(training, true);
    const outOfSample = sharpes(training, false);
    const winner = inSample.indexOf(Math.max(...inSample));
    const place = rank(outOfSample).ranks[winner] as number;
    const share = place / (strategies + 1);
    const logit = Math.log(share / (1 - share));
    logits.push(logit);
    if (logit <= 0) low += 1;
    if ((outOfSample[winner] as number) < 0) losses += 1;
  } while (nextCombination(chosen, blocks));
  return {
    probability: low / logits.length,
    logits: Float64Array.from(logits),
    lossProbability: losses / logits.length,
    splits: logits.length,
    rows: size * blocks,
  };
}

export type SnoopingOptions = {
  readonly prng: Prng;
  readonly resamples?: number;
  // By default the longest of the columns' optimal block lengths.
  readonly meanBlock?: number;
};

export type SnoopingTest = TestResult & {
  // The column with the largest statistic.
  readonly best: number;
  readonly meanBlock: number;
};

export type SuperiorPredictiveAbility = SnoopingTest & {
  // pValue is Hansen's consistent one. The other two bound it: liberal treats
  // every poor column as irrelevant and conservative treats none so.
  readonly liberal: number;
  readonly conservative: number;
};

const DEFAULT_RESAMPLES = 2000;

type Resampling = {
  readonly means: Float64Array;
  readonly meanBlock: number;
  readonly resamples: number;
  // Calls visit with the column means of each resample. All columns are
  // resampled with the same rows, which keeps how they move together.
  run(visit: (means: Float64Array) => void): void;
};

function resampling(performance: Matrix, options: SnoopingOptions): Resampling {
  finiteSeries(performance.data, "performance");
  const { rows, columns } = performance;
  if (rows < 3) throw invalid(`${rows} periods are too few to resample`);
  const resamples = wholeNumber(
    options.resamples ?? DEFAULT_RESAMPLES,
    "resamples",
    100,
  );
  let meanBlock = options.meanBlock ?? 1;
  if (options.meanBlock === undefined) {
    for (let k = 0; k < columns; k += 1) {
      meanBlock = Math.max(
        meanBlock,
        optimalBlockLength(performance.column(k)),
      );
    }
  }
  const averages = (weightOf: (row: number) => number): Float64Array => {
    const means = new Float64Array(columns);
    for (let row = 0; row < rows; row += 1) {
      const weight = weightOf(row) / rows;
      if (weight === 0) continue;
      for (let k = 0; k < columns; k += 1) {
        means[k] = (means[k] as number) + weight * performance.get(row, k);
      }
    }
    return means;
  };
  return {
    means: averages(() => 1),
    meanBlock,
    resamples,
    run(visit) {
      const indices = new Uint32Array(rows);
      const counts = new Uint32Array(rows);
      for (let draw = 0; draw < resamples; draw += 1) {
        stationaryIndices(indices, meanBlock, options.prng);
        counts.fill(0);
        for (const index of indices) {
          counts[index] = (counts[index] as number) + 1;
        }
        visit(averages((row) => counts[row] as number));
      }
    },
  };
}

// White's reality check (2000). One row per period and one column per strategy
// tried, each value its performance minus the benchmark's in that period. The
// null is that no column has a positive mean. It is not studentized, and
// columns that are clearly bad still count against the good ones, so a grid
// padded with bad variants loses power. hansenSpa mends both.
export function realityCheck(
  performance: Matrix,
  options: SnoopingOptions,
): SnoopingTest {
  const { means, meanBlock, resamples, run } = resampling(performance, options);
  const top = Math.max(...means);
  let reached = 0;
  run((drawn) => {
    let largest = Number.NEGATIVE_INFINITY;
    for (let k = 0; k < drawn.length; k += 1) {
      largest = Math.max(largest, (drawn[k] as number) - (means[k] as number));
    }
    if (largest >= top) reached += 1;
  });
  return {
    test: "White reality check",
    statistic: Math.sqrt(performance.rows) * top,
    pValue: (reached + 1) / (resamples + 1),
    n: performance.rows,
    best: means.indexOf(top),
    meanBlock,
  };
}

// Hansen's test for superior predictive ability (2005), on the same input.
export function hansenSpa(
  performance: Matrix,
  options: SnoopingOptions,
): SuperiorPredictiveAbility {
  const { means, meanBlock, resamples, run } = resampling(performance, options);
  const n = performance.rows;
  const errors = means.map((mean, k) => {
    const error = Math.sqrt(
      stationaryVariance(performance.column(k), meanBlock) / n,
    );
    if (!isRounding(error, mean)) return error;
    if (mean > 0) {
      throw invalid(`column ${k} beats the benchmark by a constant`);
    }
    return 0;
  });
  // A column that never differs from the benchmark has no statistic.
  const live = Array.from(errors.keys()).filter(
    (k) => (errors[k] as number) > 0,
  );
  let statistic = 0;
  let best = 0;
  for (const k of live) {
    const value = (means[k] as number) / (errors[k] as number);
    if (value > statistic) {
      statistic = value;
      best = k;
    }
  }
  const cut = -Math.sqrt(2 * Math.log(Math.log(Math.max(n, 3))));
  const centres = {
    liberal: means.map((mean) => Math.max(mean, 0)),
    consistent: means.map((mean, k) =>
      mean >= cut * (errors[k] as number) ? mean : 0,
    ),
    conservative: means,
  };
  const reached = { liberal: 0, consistent: 0, conservative: 0 };
  const kinds = ["liberal", "consistent", "conservative"] as const;
  run((drawn) => {
    for (const kind of kinds) {
      let largest = 0;
      for (const k of live) {
        const gap = (drawn[k] as number) - (centres[kind][k] as number);
        largest = Math.max(largest, gap / (errors[k] as number));
      }
      if (largest >= statistic) reached[kind] += 1;
    }
  });
  const pValue = (count: number): number => (count + 1) / (resamples + 1);
  return {
    test: "Hansen SPA",
    statistic,
    pValue: pValue(reached.consistent),
    liberal: pValue(reached.liberal),
    conservative: pValue(reached.conservative),
    n,
    best,
    meanBlock,
  };
}

// n times the variance of the mean of a stationary bootstrap resample, which
// has a closed form (Politis and Romano, 1994): autocovariances round the
// circle, weighted by the chance that a block is still running.
function stationaryVariance(values: Float64Array, meanBlock: number): number {
  const n = values.length;
  const centre = values.reduce((sum, value) => sum + value, 0) / n;
  const x = values.map((value) => value - centre);
  const keep = 1 - 1 / meanBlock;
  let sum = 0;
  for (let lag = 0, weight = 1; lag < n && weight > 1e-12; lag += 1) {
    let product = 0;
    for (let t = 0; t < n; t += 1) {
      product +=
        (x[t] as number) * (x[t + lag < n ? t + lag : t + lag - n] as number);
    }
    sum += (lag === 0 ? 1 : 2 * (1 - lag / n)) * weight * (product / n);
    weight *= keep;
  }
  return sum;
}
