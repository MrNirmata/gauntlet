import {
  finite,
  invalid,
  positive,
  probability,
  wholeNumber,
} from "./check.ts";
import {
  binomialMass,
  incompleteBeta,
  incompleteGamma,
  logBeta,
  normalCdf,
  normalPdf,
  normalQuantile,
  normalSf,
  poissonMass,
  type Tails,
} from "./special.ts";
import type { Alternative } from "./types.ts";

export type Distribution = {
  pdf(x: number): number;
  // P(X <= x)
  cdf(x: number): number;
  // P(X > x), computed as itself and not as 1 - cdf(x).
  sf(x: number): number;
  quantile(p: number): number;
  // The x with sf(x) = p. For a small p this is the one to call:
  // quantile(1 - p) has already lost p.
  upperQuantile(p: number): number;
};

export type DiscreteDistribution = {
  pmf(k: number): number;
  cdf(k: number): number;
  sf(k: number): number;
  // The smallest k with cdf(k) >= p.
  quantile(p: number): number;
};

export function normal(mean = 0, deviation = 1): Distribution {
  finite(mean, "mean");
  positive(deviation, "deviation");
  const z = (x: number): number => (x - mean) / deviation;
  return {
    pdf: (x) => normalPdf(z(x)) / deviation,
    cdf: (x) => normalSf(-z(x)),
    sf: (x) => normalSf(z(x)),
    quantile: (p) => mean + deviation * normalQuantile(p),
    upperQuantile: (p) => mean - deviation * normalQuantile(p),
  };
}

// The p-value of a statistic with this symmetric null distribution.
export function symmetricP(
  distribution: Pick<Distribution, "cdf" | "sf">,
  statistic: number,
  alternative: Alternative,
): number {
  if (alternative === "greater") return distribution.sf(statistic);
  if (alternative === "less") return distribution.cdf(statistic);
  return Math.min(1, 2 * distribution.sf(Math.abs(statistic)));
}

export function normalP(z: number, alternative: Alternative): number {
  return symmetricP({ cdf: normalCdf, sf: normalSf }, z, alternative);
}

const SOLVER_STEPS = 500;

// Solves tail(u) = p by Newton's method on the logarithm of the tail. In u,
// the log of a gamma variable or the logit of a beta variable, the tail is
// log-concave and close to exp(linear) far out, so a p of 1e-300 costs a few
// steps. The bracket is for the steps that overshoot.
function solveTail(
  tail: (u: number) => number,
  density: (u: number) => number,
  rising: boolean,
  p: number,
  start: number,
): number {
  let low = Number.NEGATIVE_INFINITY;
  let high = Number.POSITIVE_INFINITY;
  let u = start;
  let reach = 1;
  for (let step = 0; step < SOLVER_STEPS; step += 1) {
    const at = tail(u);
    const gap = at > 0 ? Math.log(at) - Math.log(p) : Number.NEGATIVE_INFINITY;
    if (gap === 0) return u;
    if (gap > 0 === rising) high = u;
    else low = u;
    const slope = (rising ? 1 : -1) * (density(u) / at);
    let next = u - gap / slope;
    if (!(next > low && next < high)) {
      if (low === Number.NEGATIVE_INFINITY) next = high - reach;
      else if (high === Number.POSITIVE_INFINITY) next = low + reach;
      else next = low + (high - low) / 2;
      reach *= 2;
      if (next === low || next === high) return next;
    } else if (Math.abs(gap) < 1e-9) {
      // Newton squares the error, so this step is the last one that matters.
      return next;
    }
    u = next;
  }
  return u;
}

function quantiles(
  tails: (u: number) => Tails,
  density: (u: number) => number,
  start: number,
  toValue: (u: number) => number,
): Pick<Distribution, "quantile" | "upperQuantile"> {
  const middle = tails(start);
  const solve = (p: number, upper: boolean): number => {
    probability(p, "p");
    if (p === 0) return toValue(upper ? Infinity : -Infinity);
    if (p === 1) return toValue(upper ? -Infinity : Infinity);
    // Work on the side of the start where the wanted tail is the smaller one.
    const swap = p > (upper ? middle.upper : middle.lower);
    const useUpper = upper !== swap;
    return toValue(
      solveTail(
        (u) => (useUpper ? tails(u).upper : tails(u).lower),
        density,
        !useUpper,
        swap ? 1 - p : p,
        start,
      ),
    );
  };
  return {
    quantile: (p) => solve(p, false),
    upperQuantile: (p) => solve(p, true),
  };
}

const logistic = (u: number): number =>
  u >= 0 ? 1 / (1 + Math.exp(-u)) : Math.exp(u) / (1 + Math.exp(u));

// The beta distribution in u = log(x / (1 - x)), where x and 1 - x are both
// exact. Student's t and F are read off it.
function logitBeta(a: number, b: number) {
  positive(a, "a");
  positive(b, "b");
  const scale = (a * b) / (a + b);
  return {
    tails: (u: number): Tails =>
      incompleteBeta(a, b, logistic(u), logistic(-u)),
    density: (u: number): number =>
      scale * binomialMass(a, a + b, logistic(u), logistic(-u)),
    centre: Math.log(a) - Math.log(b),
  };
}

export function betaDistribution(a: number, b: number): Distribution {
  const { tails, density, centre } = logitBeta(a, b);
  const at = (x: number): Tails =>
    incompleteBeta(a, b, Math.min(1, Math.max(0, x)));
  return {
    pdf: (x) => {
      if (x < 0 || x > 1) return 0;
      if (x === 0) return a < 1 ? Infinity : a === 1 ? b : 0;
      if (x === 1) return b < 1 ? Infinity : b === 1 ? a : 0;
      return (
        (((a * b) / (a + b)) * binomialMass(a, a + b, x, 1 - x)) / x / (1 - x)
      );
    },
    cdf: (x) => at(x).lower,
    sf: (x) => at(x).upper,
    ...quantiles(tails, density, centre, logistic),
  };
}

export function fisherF(numerator: number, denominator: number): Distribution {
  positive(numerator, "numerator degrees of freedom");
  positive(denominator, "denominator degrees of freedom");
  const a = numerator / 2;
  const b = denominator / 2;
  const { tails, density, centre } = logitBeta(a, b);
  const at = (x: number): Tails => {
    if (Number.isNaN(x)) throw invalid("x is NaN");
    if (x <= 0) return { lower: 0, upper: 1 };
    const odds = (numerator / denominator) * x;
    return incompleteBeta(a, b, 1 / (1 + 1 / odds), 1 / (1 + odds));
  };
  return {
    pdf: (x) => {
      if (x < 0) return 0;
      if (x === 0) return a < 1 ? Infinity : a === 1 ? 1 : 0;
      const odds = (numerator / denominator) * x;
      return (
        (((a * b) / (a + b)) *
          binomialMass(a, a + b, 1 / (1 + 1 / odds), 1 / (1 + odds))) /
        x
      );
    },
    cdf: (x) => at(x).lower,
    sf: (x) => at(x).upper,
    ...quantiles(
      tails,
      density,
      centre,
      (u) => (denominator / numerator) * Math.exp(u),
    ),
  };
}

export function studentT(freedom: number): Distribution {
  positive(freedom, "degrees of freedom");
  const { tails, density, centre } = logitBeta(0.5, freedom / 2);
  // P(T > |t|)
  const beyond = (t: number): number => {
    if (Number.isNaN(t)) throw invalid("t is NaN");
    const odds = (t / freedom) * t;
    return (
      0.5 *
      incompleteBeta(0.5, freedom / 2, 1 / (1 + 1 / odds), 1 / (1 + odds)).upper
    );
  };
  const size = quantiles(
    tails,
    density,
    centre,
    (u) => Math.sqrt(freedom) * Math.exp(u / 2),
  );
  const upperQuantile = (p: number): number => {
    probability(p, "p");
    if (p === 0.5) return 0;
    return p < 0.5
      ? size.upperQuantile(2 * p)
      : -size.upperQuantile(2 * (1 - p));
  };
  const height = Math.exp(-logBeta(0.5, freedom / 2)) / Math.sqrt(freedom);
  return {
    pdf: (t) =>
      height * Math.exp((-(freedom + 1) / 2) * Math.log1p((t / freedom) * t)),
    cdf: (t) => (t <= 0 ? beyond(t) : 1 - beyond(t)),
    sf: (t) => (t >= 0 ? beyond(t) : 1 - beyond(t)),
    quantile: (p) => 0 - upperQuantile(p),
    upperQuantile,
  };
}

export function chiSquare(freedom: number): Distribution {
  const a = positive(freedom, "degrees of freedom") / 2;
  const at = (x: number): Tails => incompleteGamma(a, Math.max(0, x / 2));
  return {
    pdf: (x) => {
      if (x < 0) return 0;
      if (x === 0) return a < 1 ? Infinity : a === 1 ? 0.5 : 0;
      return (a * poissonMass(a, x / 2)) / x;
    },
    cdf: (x) => at(x).lower,
    sf: (x) => at(x).upper,
    ...quantiles(
      (u) => incompleteGamma(a, Math.exp(u)),
      (u) => a * poissonMass(a, Math.exp(u)),
      Math.log(a),
      (u) => 2 * Math.exp(u),
    ),
  };
}

// The smallest k in [0, limit] with cdf(k) >= p.
function smallest(
  cdf: (k: number) => number,
  p: number,
  start: number,
  limit: number,
): number {
  let high = Math.min(limit, Math.max(1, Math.ceil(start)));
  while (high < limit && cdf(high) < p) high = Math.min(limit, 2 * high);
  let low = 0;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (cdf(middle) >= p) high = middle;
    else low = middle + 1;
  }
  return high;
}

export function binomial(trials: number, p: number): DiscreteDistribution {
  wholeNumber(trials, "trials");
  probability(p, "p");
  const q = 1 - p;
  const at = (x: number): Tails => {
    const k = Math.floor(x);
    if (Number.isNaN(k)) throw invalid("k is NaN");
    if (k < 0) return { lower: 0, upper: 1 };
    if (k >= trials) return { lower: 1, upper: 0 };
    // P(X > k) = I_p(k + 1, n - k)
    const { lower, upper } = incompleteBeta(k + 1, trials - k, p, q);
    return { lower: upper, upper: lower };
  };
  return {
    pmf: (k) => (Number.isInteger(k) ? binomialMass(k, trials, p, q) : 0),
    cdf: (k) => at(k).lower,
    sf: (k) => at(k).upper,
    quantile: (level) => {
      probability(level, "p");
      return smallest((k) => at(k).lower, level, trials * p, trials);
    },
  };
}

export function poisson(mean: number): DiscreteDistribution {
  if (mean !== 0) positive(mean, "mean");
  const at = (x: number): Tails => {
    const k = Math.floor(x);
    if (Number.isNaN(k)) throw invalid("k is NaN");
    if (k < 0) return { lower: 0, upper: 1 };
    if (k === Infinity) return { lower: 1, upper: 0 };
    const { lower, upper } = incompleteGamma(k + 1, mean);
    return { lower: upper, upper: lower };
  };
  return {
    pmf: (k) => (Number.isInteger(k) ? poissonMass(k, mean) : 0),
    cdf: (k) => at(k).lower,
    sf: (k) => at(k).upper,
    quantile: (level) => {
      probability(level, "p");
      if (level === 1) return mean === 0 ? 0 : Infinity;
      return smallest((k) => at(k).lower, level, mean, Number.MAX_SAFE_INTEGER);
    },
  };
}
