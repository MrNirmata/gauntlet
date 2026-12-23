import { finite, invalid, openUnit, positive } from "./check.ts";
import { studentT } from "./distributions.ts";
import {
  integratePeak,
  normalCdf,
  normalQuantile,
  poissonMass,
} from "./special.ts";

export type PowerOptions = {
  readonly alpha?: number;
  readonly power?: number;
  readonly alternative?: "two-sided" | "one-sided";
};

type Settings = {
  readonly alpha: number;
  readonly power: number;
  // What one tail gets.
  readonly tail: number;
  readonly alternative: "two-sided" | "one-sided";
};

function settings(options: PowerOptions): Settings {
  const alpha = openUnit(options.alpha ?? 0.05, "alpha");
  const power = openUnit(options.power ?? 0.8, "power");
  const alternative = options.alternative ?? "two-sided";
  const tail = alternative === "two-sided" ? alpha / 2 : alpha;
  if (power <= tail) {
    throw invalid(`a test at ${alpha} has that much power with no data`);
  }
  return { alpha, power, tail, alternative };
}

// Power of the pooled two-proportion z test with n trials in each group, by
// the normal approximation (Fleiss, Levin and Paik, 2003). The chance of a
// significant result in the wrong direction is left out.
export function proportionPower(
  baseline: number,
  candidate: number,
  perGroup: number,
  options: PowerOptions = {},
): number {
  const p = openUnit(baseline, "baseline");
  const q = openUnit(candidate, "candidate");
  const { tail } = settings(options);
  positive(perGroup, "perGroup");
  const pooled = (p + q) / 2;
  const underNull = Math.sqrt(2 * pooled * (1 - pooled));
  const underGap = Math.sqrt(p * (1 - p) + q * (1 - q));
  const reach = Math.abs(q - p) * Math.sqrt(perGroup);
  return normalCdf((reach + normalQuantile(tail) * underNull) / underGap);
}

// Trials needed in each group. They have to be independent. For k trials on
// each task multiply by designEffect, or count tasks.
export function proportionSampleSize(
  baseline: number,
  candidate: number,
  options: PowerOptions = {},
): number {
  const p = openUnit(baseline, "baseline");
  const q = openUnit(candidate, "candidate");
  if (p === q) throw invalid("no sample size finds a difference of 0");
  const { tail, power } = settings(options);
  const pooled = (p + q) / 2;
  const sum =
    -normalQuantile(tail) * Math.sqrt(2 * pooled * (1 - pooled)) +
    normalQuantile(power) * Math.sqrt(p * (1 - p) + q * (1 - q));
  return Math.ceil((sum / (q - p)) ** 2);
}

// The smallest gain over the baseline rate that a test of this size finds
// with the asked power. undefined when even a rate of 1 would be missed.
export function proportionDetectable(
  baseline: number,
  perGroup: number,
  options: PowerOptions = {},
): number | undefined {
  openUnit(baseline, "baseline");
  const { power } = settings(options);
  const room = 1 - baseline;
  const top = room * (1 - 1e-9);
  const reached = (gain: number): boolean =>
    proportionPower(baseline, baseline + gain, perGroup, options) >= power;
  if (!reached(top)) return undefined;
  return bisect(reached, 0, top);
}

// The least x in (low, high] for which `reached` holds, given that it holds at
// high and is monotone.
function bisect(
  reached: (x: number) => boolean,
  low: number,
  high: number,
): number {
  let under = low;
  let over = high;
  while (over - under > 1e-12 * over) {
    const middle = (under + over) / 2;
    if (middle <= under || middle >= over) break;
    if (reached(middle)) over = middle;
    else under = middle;
  }
  return over;
}

// How many times the trials cost when a task's trials are alike. The
// intraclass correlation is the share of the variance that is between tasks.
export function designEffect(
  trialsPerTask: number,
  intraclassCorrelation: number,
): number {
  positive(trialsPerTask, "trialsPerTask");
  if (!(intraclassCorrelation >= 0 && intraclassCorrelation <= 1)) {
    throw invalid("an intraclass correlation is between 0 and 1");
  }
  return 1 + (trialsPerTask - 1) * intraclassCorrelation;
}

// P(T > critical) for T = (Z + shift) / sqrt(V / freedom): the noncentral t.
// Given V it is a normal tail, and the integral runs over log(V / 2).
function noncentralTail(
  critical: number,
  freedom: number,
  shift: number,
): number {
  const a = freedom / 2;
  const width = Math.min(0.25, 0.25 / Math.sqrt(a));
  const middle = Math.log(a);
  const reach = 60 * width;
  return integratePeak(
    (u) => {
      const half = Math.exp(u);
      const scale = Math.sqrt(half / a);
      return a * poissonMass(a, half) * normalCdf(shift - critical * scale);
    },
    middle - reach,
    middle + reach,
    width,
  );
}

// "two-sample": the two-sample t test with `n` in each group. "one-sample":
// the one-sample or paired t test with n values or pairs.
export type MeanDesign = "two-sample" | "one-sample";

// Exact for normal values. The effect is Cohen's d: the difference divided by
// the standard deviation of one value, or of one paired difference.
export function meanPower(
  effect: number,
  n: number,
  design: MeanDesign,
  options: PowerOptions = {},
): number {
  finite(effect, "effect");
  if (!(n >= 2 && Number.isFinite(n))) throw invalid("n has to be at least 2");
  const { tail, alternative } = settings(options);
  const freedom = design === "two-sample" ? 2 * n - 2 : n - 1;
  const shift = effect * Math.sqrt(design === "two-sample" ? n / 2 : n);
  const critical = studentT(freedom).upperQuantile(tail);
  const right = noncentralTail(critical, freedom, shift);
  return alternative === "one-sided"
    ? right
    : Math.min(1, right + noncentralTail(critical, freedom, -shift));
}

const LARGEST_SAMPLE = 1e9;

export function meanSampleSize(
  effect: number,
  design: MeanDesign,
  options: PowerOptions = {},
): number {
  const { power, alternative } = settings(options);
  if (effect === 0) throw invalid("no sample size finds an effect of 0");
  if (alternative === "one-sided" && effect < 0) {
    throw invalid("a one-sided test looks for a positive effect");
  }
  const reached = (n: number): boolean =>
    meanPower(effect, n, design, options) >= power;
  let high = 2;
  while (!reached(high)) {
    high *= 2;
    if (high > LARGEST_SAMPLE) {
      throw invalid(`an effect of ${effect} needs over ${LARGEST_SAMPLE}`);
    }
  }
  let low = high / 2;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (reached(middle)) high = middle;
    else low = middle;
  }
  return high;
}

export function meanDetectable(
  n: number,
  design: MeanDesign,
  options: PowerOptions = {},
): number {
  const { power } = settings(options);
  const reached = (effect: number): boolean =>
    meanPower(effect, n, design, options) >= power;
  let high = 1;
  while (!reached(high)) high *= 2;
  return bisect(reached, 0, high);
}
