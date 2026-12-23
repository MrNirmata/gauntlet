import { GauntletError } from "../../base/errors.ts";

export type Objective = (x: Float64Array) => {
  readonly value: number;
  readonly gradient: Float64Array;
};

export type Minimum = {
  readonly x: Float64Array;
  readonly value: number;
  readonly gradientNorm: number;
  readonly iterations: number;
  readonly converged: boolean;
};

const MAX_ITERATIONS = 500;
const MAX_HALVINGS = 60;
// Sufficient decrease (Armijo) and curvature (Wolfe).
const DECREASE = 1e-4;
const CURVATURE = 0.9;

// BFGS with a line search for the weak Wolfe conditions by bisection, which
// keeps the inverse Hessian positive definite. A point where the objective is
// not finite counts as too far.
export function minimize(
  objective: Objective,
  start: ArrayLike<number>,
  options: { readonly tolerance?: number } = {},
): Minimum {
  const tolerance = options.tolerance ?? 1e-6;
  const n = start.length;
  let x: Float64Array = Float64Array.from(start);
  let { value, gradient } = objective(x);
  if (!Number.isFinite(value) || !gradient.every(Number.isFinite)) {
    throw new GauntletError(
      "invalid-argument",
      "the objective is not finite where the search starts",
    );
  }
  const inverse = identity(n);
  let iterations = 0;
  let fresh = true;
  while (iterations < MAX_ITERATIONS && norm(gradient) > tolerance) {
    iterations += 1;
    let direction = apply(inverse, gradient).map((item) => -item);
    let slope = dot(direction, gradient);
    if (!(slope < 0)) {
      reset(inverse, n);
      direction = gradient.map((item) => -item);
      slope = -dot(gradient, gradient);
      fresh = true;
    }
    const step = search(objective, x, value, direction, slope, fresh);
    if (!step) {
      // The curvature that was learnt no longer fits. Along the plain
      // gradient there is a step, or this is as low as doubles go.
      if (fresh) break;
      reset(inverse, n);
      fresh = true;
      continue;
    }
    const moved = step.x.map((item, i) => item - (x[i] as number));
    const turned = step.gradient.map(
      (item, i) => item - (gradient[i] as number),
    );
    update(inverse, moved, turned, fresh);
    fresh = false;
    x = step.x;
    value = step.value;
    gradient = step.gradient;
  }
  const gradientNorm = norm(gradient);
  return {
    x,
    value,
    gradientNorm,
    iterations,
    // The gradient of a sum cannot be computed closer to zero than its
    // rounding allows.
    converged: gradientNorm <= Math.max(tolerance, 1e-7 * Math.abs(value)),
  };
}

function search(
  objective: Objective,
  x: Float64Array,
  value: number,
  direction: Float64Array,
  slope: number,
  first: boolean,
): { x: Float64Array; value: number; gradient: Float64Array } | undefined {
  let low = 0;
  let high = Number.POSITIVE_INFINITY;
  let step = first ? Math.min(1, 1 / norm(direction)) : 1;
  let best:
    | { x: Float64Array; value: number; gradient: Float64Array }
    | undefined;
  for (let turn = 0; turn < MAX_HALVINGS; turn += 1) {
    const at = x.map((item, i) => item + step * (direction[i] as number));
    const there = objective(at);
    const finite =
      Number.isFinite(there.value) && there.gradient.every(Number.isFinite);
    if (!finite || there.value > value + DECREASE * step * slope) {
      high = step;
    } else {
      best = { x: at, value: there.value, gradient: there.gradient };
      if (dot(there.gradient, direction) >= CURVATURE * slope) return best;
      low = step;
    }
    step = high === Number.POSITIVE_INFINITY ? 2 * step : (low + high) / 2;
  }
  return best;
}

function update(
  inverse: Float64Array[],
  s: Float64Array,
  y: Float64Array,
  fresh: boolean,
): void {
  const curvature = dot(s, y);
  if (!(curvature > 1e-14 * norm(s) * norm(y))) return;
  const n = s.length;
  if (fresh) {
    const scale = curvature / dot(y, y);
    for (let i = 0; i < n; i += 1) (inverse[i] as Float64Array)[i] = scale;
  }
  const hy = apply(inverse, y);
  const factor = (1 + dot(y, hy) / curvature) / curvature;
  for (let i = 0; i < n; i += 1) {
    const row = inverse[i] as Float64Array;
    for (let j = 0; j < n; j += 1) {
      row[j] =
        (row[j] as number) +
        factor * (s[i] as number) * (s[j] as number) -
        ((hy[i] as number) * (s[j] as number) +
          (s[i] as number) * (hy[j] as number)) /
          curvature;
    }
  }
}

function identity(n: number): Float64Array[] {
  const matrix = Array.from({ length: n }, () => new Float64Array(n));
  reset(matrix, n);
  return matrix;
}

function reset(matrix: Float64Array[], n: number): void {
  for (let i = 0; i < n; i += 1) {
    (matrix[i] as Float64Array).fill(0)[i] = 1;
  }
}

function apply(matrix: readonly Float64Array[], x: Float64Array): Float64Array {
  return x.map((_, i) => dot(matrix[i] as Float64Array, x));
}

function dot(a: Float64Array, b: Float64Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) {
    sum += (a[i] as number) * (b[i] as number);
  }
  return sum;
}

function norm(x: Float64Array): number {
  return Math.sqrt(dot(x, x));
}

// By central differences, for a function whose derivative is not worth
// writing out.
export function withGradient(
  f: (x: Float64Array) => number,
  step = 1e-5,
): Objective {
  return (x) => {
    const gradient = x.map((value, i) => {
      const h = step * Math.max(1, Math.abs(value));
      const at = x.slice();
      at[i] = value + h;
      const above = f(at);
      at[i] = value - h;
      return (above - f(at)) / (2 * h);
    });
    return { value: f(x), gradient };
  };
}

// The lowest point of a function with a single valley in [low, high].
export function goldenSection(
  f: (x: number) => number,
  low: number,
  high: number,
  tolerance = 1e-6,
): number {
  const ratio = (Math.sqrt(5) - 1) / 2;
  let a = low;
  let b = high;
  let c = b - ratio * (b - a);
  let d = a + ratio * (b - a);
  let atC = f(c);
  let atD = f(d);
  while (b - a > tolerance) {
    if (atC <= atD) {
      b = d;
      d = c;
      atD = atC;
      c = b - ratio * (b - a);
      atC = f(c);
    } else {
      a = c;
      c = d;
      atC = atD;
      d = a + ratio * (b - a);
      atD = f(d);
    }
  }
  return (a + b) / 2;
}
