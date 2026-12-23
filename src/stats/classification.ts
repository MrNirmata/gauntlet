import {
  finiteSeries,
  invalid,
  openUnit,
  probability,
  wholeNumber,
} from "./check.ts";
import { rank, variance } from "./describe.ts";
import { normalQuantile } from "./special.ts";
import type { Estimate, Series } from "./types.ts";

function checked(
  scores: Series,
  outcomes: readonly boolean[],
  areProbabilities: boolean,
): Float64Array {
  const values = finiteSeries(scores, "scores");
  if (values.length !== outcomes.length) {
    throw invalid(`${values.length} scores for ${outcomes.length} outcomes`);
  }
  if (areProbabilities) {
    values.forEach((value, index) => {
      probability(value, `scores[${index}]`);
    });
  }
  return values;
}

export type ReliabilityBin = {
  readonly count: number;
  readonly meanForecast: number;
  readonly observedRate: number;
};

export type Binning = {
  readonly bins?: number;
  // "equal-count" gives each bin about the same number of forecasts and never
  // splits equal ones.
  readonly by?: "equal-width" | "equal-count";
};

const DEFAULT_BINS = 10;

function assignBins(values: Float64Array, options: Binning): Uint32Array {
  const bins = wholeNumber(options.bins ?? DEFAULT_BINS, "bins", 1);
  if (options.by !== "equal-count") {
    return Uint32Array.from(values, (value) =>
      Math.min(bins - 1, Math.floor(value * bins)),
    );
  }
  const { ranks } = rank(values);
  // The midrank is shared by equal values, so they land together.
  return Uint32Array.from(ranks, (place) =>
    Math.min(bins - 1, Math.floor(((place - 0.5) / values.length) * bins)),
  );
}

// The points of a reliability diagram. Empty bins are left out.
export function reliabilityBins(
  forecasts: Series,
  outcomes: readonly boolean[],
  options: Binning = {},
): ReliabilityBin[] {
  const values = checked(forecasts, outcomes, true);
  const sums = new Map<number, { count: number; sum: number; hits: number }>();
  assignBins(values, options).forEach((bin, index) => {
    const entry = sums.get(bin) ?? { count: 0, sum: 0, hits: 0 };
    entry.count += 1;
    entry.sum += values[index] as number;
    entry.hits += outcomes[index] ? 1 : 0;
    sums.set(bin, entry);
  });
  return [...sums.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, { count, sum, hits }]) => ({
      count,
      meanForecast: sum / count,
      observedRate: hits / count,
    }));
}

// The mean gap between forecast and observed rate, weighted by bin. It is
// biased upward: a perfectly calibrated forecaster scores above 0, by more
// with more bins and fewer forecasts. Compare it only at the same n and bins.
export function expectedCalibrationError(
  forecasts: Series,
  outcomes: readonly boolean[],
  options: Binning = {},
): number {
  let sum = 0;
  for (const bin of reliabilityBins(forecasts, outcomes, options)) {
    sum += bin.count * Math.abs(bin.meanForecast - bin.observedRate);
  }
  return sum / forecasts.length;
}

export type Brier = {
  readonly score: number;
  // Murphy's parts (1973): score = reliability - resolution + uncertainty +
  // withinBin. Lower reliability is better, higher resolution is better, and
  // uncertainty belongs to the outcomes and not to the forecaster.
  readonly reliability: number;
  readonly resolution: number;
  readonly uncertainty: number;
  // What binning leaves over (Stephenson and others, 2008). It is 0 when each
  // bin holds one forecast value.
  readonly withinBin: number;
};

export function brierScore(
  forecasts: Series,
  outcomes: readonly boolean[],
  options: Binning = {},
): Brier {
  const values = checked(forecasts, outcomes, true);
  const n = values.length;
  let score = 0;
  let hits = 0;
  values.forEach((value, index) => {
    const outcome = outcomes[index] ? 1 : 0;
    score += (value - outcome) ** 2 / n;
    hits += outcome;
  });
  const base = hits / n;
  let reliability = 0;
  let resolution = 0;
  for (const bin of reliabilityBins(values, outcomes, options)) {
    const share = bin.count / n;
    reliability += share * (bin.meanForecast - bin.observedRate) ** 2;
    resolution += share * (bin.observedRate - base) ** 2;
  }
  const uncertainty = base * (1 - base);
  return {
    score,
    reliability,
    resolution,
    uncertainty,
    withinBin: score - (reliability - resolution + uncertainty),
  };
}

// The chance that a positive scores above a negative, ties counted half, with
// DeLong's variance (1988) computed from midranks (Sun and Xu, 2014). The
// interval is symmetric in the logit, which keeps it inside 0 to 1. When the
// classes separate completely that variance is 0, and the interval then comes
// from Newcombe's method 5 (2006), which does not claim certainty.
export function rocAuc(
  scores: Series,
  outcomes: readonly boolean[],
  level = 0.95,
): Estimate & { readonly standardError: number } {
  const values = checked(scores, outcomes, false);
  const z = -normalQuantile((1 - openUnit(level, "level")) / 2);
  const positives = values.filter((_, index) => outcomes[index]);
  const negatives = values.filter((_, index) => !outcomes[index]);
  const m = positives.length;
  const n = negatives.length;
  if (m < 2 || n < 2) {
    throw invalid(`${m} positives and ${n} negatives, and it needs 2 of each`);
  }
  const joined = new Float64Array(m + n);
  joined.set(positives);
  joined.set(negatives, m);
  const all = rank(joined).ranks;
  const withinPositives = rank(positives).ranks;
  const withinNegatives = rank(negatives).ranks;
  // For each positive the share of negatives under it, and the reverse.
  const above = withinPositives.map(
    (own, index) => ((all[index] as number) - own) / n,
  );
  const under = withinNegatives.map(
    (own, index) => 1 - ((all[m + index] as number) - own) / m,
  );
  const value = above.reduce((sum, share) => sum + share, 0) / m;
  const standardError = Math.sqrt(variance(above) / m + variance(under) / n);
  const estimate = { value, level, n: m + n, standardError };
  if (standardError === 0) {
    return { ...estimate, ...scoreLimits(value, m, n, z) };
  }
  const centre = Math.log(value / (1 - value));
  const reach = (z * standardError) / (value * (1 - value));
  return {
    ...estimate,
    low: 1 / (1 + Math.exp(reach - centre)),
    high: 1 / (1 + Math.exp(-reach - centre)),
  };
}

function scoreLimits(
  value: number,
  m: number,
  n: number,
  z: number,
): { readonly low: number; readonly high: number } {
  const half = (m + n) / 2 - 1;
  const spread = (area: number): number =>
    Math.sqrt(
      (area *
        (1 - area) *
        (1 + half * ((1 - area) / (2 - area) + area / (1 + area)))) /
        (m * n),
    );
  const limit = (end: number): number => {
    let inside = value;
    let outside = end;
    for (let step = 0; step < 60; step += 1) {
      const middle = (inside + outside) / 2;
      if (Math.abs(middle - value) <= z * spread(middle)) inside = middle;
      else outside = middle;
    }
    return inside;
  };
  return { low: limit(0), high: limit(1) };
}

export type PrecisionRecallPoint = {
  // Everything scored at least this is called positive.
  readonly threshold: number;
  readonly precision: number;
  readonly recall: number;
};

export type PrecisionRecall = {
  // From the highest threshold down.
  readonly points: readonly PrecisionRecallPoint[];
  // The step-wise area. A straight line between two points of this curve is
  // not reachable, so the trapezoid rule would be too kind. A scorer that
  // knows nothing gets the share of positives and not 0.5.
  readonly averagePrecision: number;
};

export function precisionRecall(
  scores: Series,
  outcomes: readonly boolean[],
): PrecisionRecall {
  const values = checked(scores, outcomes, false);
  const total = outcomes.filter(Boolean).length;
  if (total === 0) throw invalid("no positives, so recall is not defined");
  const order = Array.from(values.keys()).sort(
    (a, b) => (values[b] as number) - (values[a] as number),
  );
  const points: PrecisionRecallPoint[] = [];
  let hits = 0;
  let averagePrecision = 0;
  let recallBefore = 0;
  order.forEach((index, place) => {
    if (outcomes[index]) hits += 1;
    const threshold = values[index] as number;
    const next = order[place + 1];
    if (next !== undefined && values[next] === threshold) return;
    const precision = hits / (place + 1);
    const recall = hits / total;
    averagePrecision += (recall - recallBefore) * precision;
    recallBefore = recall;
    points.push({ threshold, precision, recall });
  });
  return { points, averagePrecision };
}
