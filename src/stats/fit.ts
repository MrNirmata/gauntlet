import {
  finiteSeries,
  invalid,
  probability,
  sameLength,
  wholeNumber,
} from "./check.ts";
import { chiSquare } from "./distributions.ts";
import { Matrix } from "./matrix.ts";
import { binomialMass } from "./special.ts";
import type { Series, TestResult } from "./types.ts";

// The matrix of the exact method has about 4 sqrt(n) rows, and its power costs
// the cube of that.
const EXACT_ONE_SAMPLE = 1000;
// Steps through the lattice of the exact two-sample method.
const EXACT_TWO_SAMPLE = 4_000_000;

// Two-sided. The distribution has to be fixed beforehand. With parameters
// estimated from these same values the p-value is far too large (Lilliefors),
// and it is not valid for discrete distributions.
export function kolmogorovSmirnov(
  values: Series,
  cdf: (x: number) => number,
): TestResult {
  const sorted = finiteSeries(values, "values").sort();
  const n = sorted.length;
  let statistic = 0;
  sorted.forEach((value, index) => {
    const at = probability(cdf(value), `cdf(${value})`);
    statistic = Math.max(statistic, (index + 1) / n - at, at - index / n);
  });
  return {
    test: "Kolmogorov-Smirnov",
    statistic,
    pValue: kolmogorovSf(statistic, n),
    n,
  };
}

// P(D_n >= d).
export function kolmogorovSf(d: number, n: number): number {
  wholeNumber(n, "n", 1);
  if (d <= 0.5 / n) return 1;
  if (d >= 1) return 0;
  // The two one-sided events are all but exclusive this far out. The error is
  // under 1e-10 of the value, and nothing is subtracted from 1.
  if (n * d * d > 4) return Math.min(1, 2 * oneSidedSf(d, n));
  if (n <= EXACT_ONE_SAMPLE) return 1 - marsagliaTsangWang(d, n);
  // For larger n, both approximations below have a relative error under 1e-4.
  const z = Math.sqrt(n) * d;
  if (z * z > 1.2) {
    // The chance that both one-sided events happen, from the limit.
    return 2 * oneSidedSf(d, n) - 2 * Math.exp(-8 * z * z);
  }
  // Vrbik's shift of the argument (2018) removes the first two correction
  // terms from the limit distribution.
  return limitSf(z + 1 / (6 * Math.sqrt(n)) + (z - 1) / (4 * n));
}

// Birnbaum and Tingey (1951): every term is positive.
function oneSidedSf(d: number, n: number): number {
  let sum = 0;
  for (let j = 0; j <= Math.floor(n * (1 - d)); j += 1) {
    const p = d + j / n;
    if (p >= 1) break;
    sum += (binomialMass(j, n, p, 1 - p) * d) / p;
  }
  return Math.min(1, sum);
}

function limitSf(z: number): number {
  if (z < 1) {
    // The other form of the theta series, which converges for small z.
    const factor = -(Math.PI * Math.PI) / (8 * z * z);
    let sum = 0;
    for (let odd = 1; odd <= 19; odd += 2) sum += Math.exp(factor * odd * odd);
    return 1 - (Math.sqrt(2 * Math.PI) / z) * sum;
  }
  let sum = 0;
  for (let k = 1; k <= 10; k += 1) {
    sum += (k % 2 === 1 ? 2 : -2) * Math.exp(-2 * k * k * z * z);
  }
  return sum;
}

// P(D_n < d) as an entry of a matrix power (Marsaglia, Tsang and Wang, 2003).
function marsagliaTsangWang(d: number, n: number): number {
  const k = Math.floor(n * d) + 1;
  const size = 2 * k - 1;
  const h = k - n * d;
  let base = new Matrix(size, size);
  for (let i = 0; i < size; i += 1) {
    for (let j = 0; j < size; j += 1) {
      if (i - j + 1 >= 0) base.set(i, j, 1);
    }
  }
  for (let i = 0; i < size; i += 1) {
    base.set(i, 0, base.get(i, 0) - h ** (i + 1));
    base.set(size - 1, i, base.get(size - 1, i) - h ** (size - i));
  }
  if (2 * h > 1) {
    base.set(size - 1, 0, base.get(size - 1, 0) + (2 * h - 1) ** size);
  }
  for (let i = 0; i < size; i += 1) {
    for (let j = 0; j < size; j += 1) {
      for (let g = 1; g <= i - j + 1; g += 1) {
        base.set(i, j, base.get(i, j) / g);
      }
    }
  }
  // The entries of the power overflow, so its scale is kept as a logarithm.
  let power = Matrix.identity(size);
  let powerLog = 0;
  let baseLog = 0;
  for (let rest = n; rest > 0; rest = Math.floor(rest / 2)) {
    if (rest % 2 === 1) {
      const next = rescaled(power.multiply(base));
      power = next.matrix;
      powerLog += baseLog + next.log;
    }
    if (rest > 1) {
      const next = rescaled(base.multiply(base));
      base = next.matrix;
      baseLog = 2 * baseLog + next.log;
    }
  }
  let log = powerLog;
  for (let i = 1; i <= n; i += 1) log += Math.log(i / n);
  return Math.min(1, power.get(k - 1, k - 1) * Math.exp(log));
}

function rescaled(matrix: Matrix): {
  readonly matrix: Matrix;
  readonly log: number;
} {
  let largest = 0;
  for (const value of matrix.data) largest = Math.max(largest, Math.abs(value));
  return {
    matrix: new Matrix(
      matrix.rows,
      matrix.columns,
      matrix.data.map((value) => value / largest),
    ),
    log: Math.log(largest),
  };
}

// Two-sided. Exact, given which values are tied, while the product of the
// sizes allows it. Above that the limit distribution, which is conservative
// with ties.
export function kolmogorovSmirnovTwoSample(
  first: Series,
  second: Series,
): TestResult & { readonly exact: boolean } {
  const a = finiteSeries(first, "first").sort();
  const b = finiteSeries(second, "second").sort();
  const m = a.length;
  const n = b.length;
  // Distances are kept as whole numbers, in units of 1 / (m n), so that equal
  // ones compare equal.
  let widest = 0;
  // Whether the walk may be looked at after k values: not in the middle of a
  // group of equal ones.
  const visible = new Uint8Array(m + n + 1);
  for (let i = 0, j = 0; i < m || j < n; ) {
    const value = Math.min(a[i] ?? Infinity, b[j] ?? Infinity);
    while (i < m && a[i] === value) i += 1;
    while (j < n && b[j] === value) j += 1;
    visible[i + j] = 1;
    widest = Math.max(widest, Math.abs(i * n - j * m));
  }
  const result = {
    test: "Kolmogorov-Smirnov, two samples",
    statistic: widest / (m * n),
    n: m + n,
  };
  if (m * n > EXACT_TWO_SAMPLE) {
    const size = Math.max(1, Math.round((m * n) / (m + n)));
    return {
      ...result,
      pValue: kolmogorovSf(result.statistic, size),
      exact: false,
    };
  }
  // The chance that a random interleaving has been this far off on the way to
  // (i, j). It counts the ones that were, so a small p-value stays exact.
  const reached = new Float64Array(n + 1);
  for (let i = 0; i <= m; i += 1) {
    for (let j = 0; j <= n; j += 1) {
      const far = visible[i + j] === 1 && Math.abs(i * n - j * m) >= widest;
      const fromLeft = i > 0 ? (reached[j] as number) * (i / (i + j)) : 0;
      const fromBelow = j > 0 ? (reached[j - 1] as number) * (j / (i + j)) : 0;
      reached[j] = far ? 1 : fromLeft + fromBelow;
    }
  }
  return { ...result, pValue: Math.min(1, reached[n] as number), exact: true };
}

export type ChiSquareFit = TestResult & {
  readonly freedom: number;
  // The approximation is poor when this is under about 5. Merge cells first.
  readonly smallestExpected: number;
};

// Pearson's test of counts against expected counts. `fitted` is the number of
// parameters that were estimated from the same counts.
export function chiSquareFit(
  observed: Series,
  expected: Series,
  fitted = 0,
): ChiSquareFit {
  sameLength(observed, expected, "observed", "expected");
  const counts = finiteSeries(observed, "observed", 2);
  const means = finiteSeries(expected, "expected", 2);
  const freedom = counts.length - 1 - wholeNumber(fitted, "fitted");
  if (freedom < 1) throw invalid("no degrees of freedom are left");
  let n = 0;
  let total = 0;
  let statistic = 0;
  counts.forEach((count, index) => {
    wholeNumber(count, `observed[${index}]`);
    const mean = means[index] as number;
    if (!(mean > 0)) throw invalid(`expected[${index}] is ${mean}`);
    n += count;
    total += mean;
    statistic += (count - mean) ** 2 / mean;
  });
  if (Math.abs(n - total) > 1e-8 * Math.max(n, total)) {
    throw invalid(`${n} observed against ${total} expected in total`);
  }
  return {
    test: "chi-square",
    statistic,
    pValue: chiSquare(freedom).sf(statistic),
    n,
    freedom,
    smallestExpected: Math.min(...means),
  };
}
