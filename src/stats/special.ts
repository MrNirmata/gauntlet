import { GauntletError } from "../base/errors.ts";
import { invalid, positive } from "./check.ts";

// Both tails of a distribution at one point. The smaller of the two is
// computed directly and keeps its relative accuracy. One minus the other
// would round a p-value of 1e-20 to 0.
export type Tails = { readonly lower: number; readonly upper: number };

const LOG_SQRT_2PI = 0.9189385332046728;
const TWO_PI = 2 * Math.PI;

// Coefficients of z^k in log gamma(2 + z): 1 - Euler's constant, then
// (-1)^k (zeta(k) - 1) / k. They fall like 4^-k on |z| <= 1/2.
const LOG_GAMMA_AT_2 = [
  0.42278433509846713, 0.3224670334241132, -0.0673523010531981,
  0.020580808427784546, -0.007385551028673986, 0.0028905103307415234,
  -0.001192753911703261, 0.0005096695247430425, -0.00022315475845357939,
  0.00009945751278180853, -0.00004492623673813314, 0.00002050721277567069,
  -0.000009439488275268397, 0.000004374866789907488, -0.000002039215753801366,
  9.55141213040742e-7, -4.492469198764566e-7, 2.1207184805554665e-7,
  -1.0043224823968099e-7, 4.7698101693639804e-8, -2.2711094608943164e-8,
  1.0838659214896955e-8, -5.183475041970047e-9, 2.4836745438024785e-9,
  -1.1921401405860912e-9, 5.731367241678862e-10, -2.7595228851242334e-10,
] as const;

// Stirling's series, in 1/x^2, for what is left of log gamma after the
// leading terms.
const STIRLING = [
  1 / 12,
  -1 / 360,
  1 / 1260,
  -1 / 1680,
  1 / 1188,
  -691 / 360360,
  1 / 156,
  -3617 / 122400,
] as const;
const STIRLING_FROM = 10;

// Enough for shape parameters up to about 1e9. The fractions below need on
// the order of the square root of the shape.
const MAX_TERMS = 200_000;
const TINY = 1e-300;

function polynomial(coefficients: readonly number[], x: number): number {
  let sum = 0;
  for (let index = coefficients.length - 1; index >= 0; index -= 1) {
    sum = sum * x + (coefficients[index] as number);
  }
  return sum;
}

export function logGamma(x: number): number {
  positive(x, "x");
  if (x < 0.5) {
    return x * polynomial(LOG_GAMMA_AT_2, x) - Math.log(x) - Math.log1p(x);
  }
  if (x < 1.5) {
    const z = x - 1;
    return z * polynomial(LOG_GAMMA_AT_2, z) - Math.log1p(z);
  }
  if (x < STIRLING_FROM) {
    let product = 1;
    let rest = x;
    while (rest > 2.5) {
      rest -= 1;
      product *= rest;
    }
    const z = rest - 2;
    return Math.log(product) + z * polynomial(LOG_GAMMA_AT_2, z);
  }
  return (x - 0.5) * Math.log(x) - x + LOG_SQRT_2PI + stirlingError(x);
}

// log gamma(x) minus the leading terms of Stirling's formula.
function stirlingError(x: number): number {
  if (x >= STIRLING_FROM) return polynomial(STIRLING, 1 / (x * x)) / x;
  return logGamma(x) - ((x - 0.5) * Math.log(x) - x + LOG_SQRT_2PI);
}

export function logBeta(a: number, b: number): number {
  const small = Math.min(positive(a, "a"), positive(b, "b"));
  const large = Math.max(a, b);
  if (large < STIRLING_FROM) {
    return logGamma(small) + logGamma(large) - logGamma(small + large);
  }
  const share = small / (small + large);
  const rest = stirlingError(large) - stirlingError(small + large);
  if (small < STIRLING_FROM) {
    return (
      logGamma(small) +
      rest +
      small -
      small * Math.log(small + large) +
      (large - 0.5) * Math.log1p(-share)
    );
  }
  return (
    LOG_SQRT_2PI -
    0.5 * Math.log(large) +
    stirlingError(small) +
    rest +
    (small - 0.5) * Math.log(share) +
    large * Math.log1p(-share)
  );
}

// x log(x / mean) + mean - x, without the cancellation near x = mean.
function deviance(x: number, mean: number): number {
  const gap = x - mean;
  if (Math.abs(gap) >= 0.1 * (x + mean)) {
    return x * (Math.log(x) - Math.log(mean)) - gap;
  }
  const ratio = gap / (x + mean);
  const square = ratio * ratio;
  let sum = gap * ratio;
  let term = 2 * x * ratio;
  // square is under 0.01 here, so ten terms are more than a double holds.
  for (let odd = 3; odd <= 21; odd += 2) {
    term *= square;
    sum += term / odd;
  }
  return sum;
}

// Binomial mass at x of n with success p and failure q = 1 - p, for real x
// and n. Loader's saddle point form (2000): the plain product of powers and
// factorials loses a digit for each factor of ten in n.
export function binomialMass(
  x: number,
  n: number,
  p: number,
  q: number,
): number {
  if (p === 0) return x === 0 ? 1 : 0;
  if (q === 0) return x === n ? 1 : 0;
  if (x === 0) return Math.exp(n * (p < q ? Math.log1p(-p) : Math.log(q)));
  if (x === n) return Math.exp(n * (q < p ? Math.log1p(-q) : Math.log(p)));
  if (x < 0 || x > n) return 0;
  const exponent =
    stirlingError(n) -
    stirlingError(x) -
    stirlingError(n - x) -
    deviance(x, n * p) -
    deviance(n - x, n * q);
  return Math.exp(exponent) * Math.sqrt(n / (TWO_PI * x * (n - x)));
}

export function poissonMass(x: number, mean: number): number {
  if (mean === 0) return x === 0 ? 1 : 0;
  if (x === 0) return Math.exp(-mean);
  if (x < 0) return 0;
  return (
    Math.exp(-stirlingError(x) - deviance(x, mean)) / Math.sqrt(TWO_PI * x)
  );
}

function complement(part: number, partIsLower: boolean): Tails {
  const small = Math.min(1, part);
  return partIsLower
    ? { lower: small, upper: 1 - small }
    : { lower: 1 - small, upper: small };
}

// The regularized incomplete beta function I_x(a, b) and its complement.
// y is 1 - x. A caller that knows it better than 1 - x can say so.
export function incompleteBeta(
  a: number,
  b: number,
  x: number,
  y = 1 - x,
): Tails {
  positive(a, "a");
  positive(b, "b");
  if (!(x >= 0 && y >= 0)) throw invalid(`x is ${x} and is not in [0, 1]`);
  if (x === 0) return { lower: 0, upper: 1 };
  if (y === 0) return { lower: 1, upper: 0 };
  const front = ((a * b) / (a + b)) * binomialMass(a, a + b, x, y);
  return x <= (a + 1) / (a + b + 2)
    ? complement(front * betaFraction(a, b, x, y), true)
    : complement(front * betaFraction(b, a, y, x), false);
}

// The fraction of DiDonato and Morris (TOMS 708, 1992), by the modified Lentz
// method. The textbook fraction starts from 1 - (a + b)x / (a + 1), which
// cancels when a and b are far apart, and Student's t with a million degrees
// of freedom is exactly that. Here the difference is gap, and it is taken
// from whichever of x and y is small.
function betaFraction(a: number, b: number, x: number, y: number): number {
  const gap = a > b ? (a + b) * y - b : a - (a + b) * x;
  let value = nonzero((a / (a + 1)) * (gap + 1));
  let c = value;
  let d = 0;
  for (let m = 1; m <= MAX_TERMS; m += 1) {
    const odd = a + 2 * m - 1;
    const weight = m * (b - m) * x;
    const alpha = ((a + m - 1) / odd) * ((a + b + m - 1) / odd) * weight * x;
    const beta =
      m + weight / odd + ((a + m) / (odd + 2)) * (gap + 1 + m * (1 + y));
    d = 1 / nonzero(beta + alpha * d);
    c = nonzero(beta + alpha / c);
    const factor = c * d;
    value *= factor;
    if (Math.abs(factor - 1) <= 4e-16) return 1 / value;
  }
  throw new GauntletError(
    "internal",
    `the incomplete beta function did not converge at a=${a} b=${b} x=${x}`,
  );
}

function nonzero(value: number): number {
  return Math.abs(value) < TINY ? TINY : value;
}

// The regularized incomplete gamma functions P(a, x) and Q(a, x).
export function incompleteGamma(a: number, x: number): Tails {
  positive(a, "a");
  if (!(x >= 0)) throw invalid(`x is ${x} and has to be at least 0`);
  if (x === 0) return { lower: 0, upper: 1 };
  if (x === Number.POSITIVE_INFINITY) return { lower: 1, upper: 0 };
  // x^a e^-x / gamma(a + 1)
  const front = poissonMass(a, x);
  if (x < a + 1) {
    let term = 1;
    let sum = 1;
    for (let n = 1; n <= MAX_TERMS; n += 1) {
      term *= x / (a + n);
      sum += term;
      if (term <= sum * 1e-17) return complement(front * sum, true);
    }
  } else {
    let b = x + 1 - a;
    let c = 1 / TINY;
    let d = 1 / nonzero(b);
    let value = d;
    for (let n = 1; n <= MAX_TERMS; n += 1) {
      const an = -n * (n - a);
      b += 2;
      d = 1 / nonzero(an * d + b);
      c = nonzero(b + an / c);
      const factor = d * c;
      value *= factor;
      if (Math.abs(factor - 1) <= 4e-16) {
        return complement(front * a * value, false);
      }
    }
  }
  throw new GauntletError(
    "internal",
    `the incomplete gamma function did not converge at a=${a} x=${x}`,
  );
}

// Cody's rational approximations (Math. Comp. 23, 1969).
const ERF_P = [
  3209.3775891384694, 377.485237685302, 113.86415415105016, 3.1611237438705655,
  0.18577770618460315,
] as const;
const ERF_Q = [
  2844.236833439171, 1282.6165260773723, 244.02463793444417, 23.601290952344122,
  1,
] as const;
const ERFC_P = [
  1230.3393547979972, 2051.0783778260716, 1712.0476126340707, 881.952221241769,
  298.6351381974001, 66.11919063714163, 8.883149794388377, 0.5641884969886701,
  2.1531153547440383e-8,
] as const;
const ERFC_Q = [
  1230.3393548037495, 3439.3676741437216, 4362.619090143247, 3290.7992357334597,
  1621.3895745666903, 537.1811018620099, 117.6939508913125, 15.744926110709835,
  1,
] as const;
const FAR_P = [
  0.0006587491615298378, 0.016083785148742275, 0.12578172611122926,
  0.36034489994980445, 0.30532663496123236, 0.016315387137302097,
] as const;
const FAR_Q = [
  0.0023352049762686918, 0.06051834131244132, 0.5279051029514285,
  1.8729528499234673, 2.568520192289822, 1,
] as const;
const ERF_SPLIT = 0.46875;
const ONE_OVER_SQRT_PI = 0.5641895835477563;

function erfNearZero(x: number): number {
  const square = x * x;
  return (x * polynomial(ERF_P, square)) / polynomial(ERF_Q, square);
}

// exp(x^2) erfc(x) for x >= ERF_SPLIT.
function scaledErfc(x: number): number {
  if (x <= 4) return polynomial(ERFC_P, x) / polynomial(ERFC_Q, x);
  const inverse = 1 / (x * x);
  const tail =
    (inverse * polynomial(FAR_P, inverse)) / polynomial(FAR_Q, inverse);
  return (ONE_OVER_SQRT_PI - tail) / x;
}

// exp(-scale x^2). At x = 30 the rounding of x^2 alone would cost three
// digits, so x is split and the square of the first part is exact.
function gaussian(x: number, scale: number): number {
  if (Math.abs(x) > 1e4) return 0;
  const head = Math.fround(x);
  return (
    Math.exp(-scale * head * head) * Math.exp(-scale * (x - head) * (x + head))
  );
}

export function erf(x: number): number {
  const size = Math.abs(x);
  if (size <= ERF_SPLIT) return erfNearZero(x);
  const value = 1 - gaussian(size, 1) * scaledErfc(size);
  return x < 0 ? -value : value;
}

export function erfc(x: number): number {
  if (Math.abs(x) <= ERF_SPLIT) return 1 - erfNearZero(x);
  const tail = gaussian(x, 1) * scaledErfc(Math.abs(x));
  return x < 0 ? 2 - tail : tail;
}

export function normalPdf(z: number): number {
  return gaussian(z, 0.5) / Math.sqrt(TWO_PI);
}

export function normalSf(z: number): number {
  if (Number.isNaN(z)) throw invalid("z is NaN");
  const x = z * Math.SQRT1_2;
  if (Math.abs(x) <= ERF_SPLIT) return 0.5 - 0.5 * erfNearZero(x);
  const tail = 0.5 * gaussian(z, 0.5) * scaledErfc(Math.abs(x));
  return z < 0 ? 1 - tail : tail;
}

export function normalCdf(z: number): number {
  return normalSf(-z);
}

// Wichura's AS 241 (1988), about 16 digits down to the smallest double.
const MIDDLE_P = [
  3.3871328727963665, 133.14166789178438, 1971.5909503065513, 13731.69376550946,
  45921.95393154987, 67265.7709270087, 33430.57558358813, 2509.0809287301227,
] as const;
const MIDDLE_Q = [
  1, 42.31333070160091, 687.1870074920579, 5394.196021424751,
  21213.794301586597, 39307.89580009271, 28729.085735721943, 5226.495278852854,
] as const;
const NEAR_P = [
  1.4234371107496835, 4.630337846156546, 5.769497221460691, 3.6478483247632045,
  1.2704582524523684, 0.2417807251774506, 0.022723844989269184,
  0.0007745450142783414,
] as const;
const NEAR_Q = [
  1, 2.053191626637759, 1.6763848301838038, 0.6897673349851,
  0.14810397642748008, 0.015198666563616457, 0.0005475938084995345,
  1.0507500716444169e-9,
] as const;
const TAIL_P = [
  6.657904643501103, 5.463784911164114, 1.7848265399172913, 0.29656057182850487,
  0.026532189526576124, 0.0012426609473880784, 0.000027115555687434876,
  2.0103343992922881e-7,
] as const;
const TAIL_Q = [
  1, 0.599832206555888, 0.1369298809227358, 0.014875361290850615,
  0.0007868691311456133, 0.000018463183175100548, 1.421511758316446e-7,
  2.0442631033899397e-15,
] as const;

export function normalQuantile(p: number): number {
  if (!(p >= 0 && p <= 1)) throw invalid(`p is ${p}, not a probability`);
  const centre = p - 0.5;
  if (Math.abs(centre) <= 0.425) {
    const r = 0.180625 - centre * centre;
    return (centre * polynomial(MIDDLE_P, r)) / polynomial(MIDDLE_Q, r);
  }
  const tail = centre < 0 ? p : 1 - p;
  if (tail === 0) return centre < 0 ? -Infinity : Infinity;
  const r = Math.sqrt(-Math.log(tail));
  const size =
    r <= 5
      ? polynomial(NEAR_P, r - 1.6) / polynomial(NEAR_Q, r - 1.6)
      : polynomial(TAIL_P, r - 5) / polynomial(TAIL_Q, r - 5);
  return centre < 0 ? -size : size;
}

const NEGLIGIBLE = 1e-18;

// The integral over the whole line of a smooth function with one peak that
// falls at least exponentially on both sides. The trapezoid rule converges
// faster than any power of the step there. The peak is looked for from
// `from` to `to` and then uphill.
export function integratePeak(
  f: (u: number) => number,
  from: number,
  to: number,
  step: number,
): number {
  let peak = from;
  let height = f(from);
  for (let u = from + step; u <= to; u += step) {
    const value = f(u);
    if (value > height) {
      height = value;
      peak = u;
    }
  }
  if (height === 0) return 0;
  for (const move of [-step, step]) {
    for (let value = f(peak + move); value > height; value = f(peak + move)) {
      height = value;
      peak += move;
    }
  }
  let sum = height;
  for (const move of [-step, step]) {
    for (let count = 1; ; count += 1) {
      const value = f(peak + count * move);
      sum += value;
      // Written so that a NaN ends the loop too.
      if (!(value > NEGLIGIBLE * sum)) break;
    }
  }
  return sum * step;
}
