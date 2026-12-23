import { finiteSeries, invalid, openUnit, wholeNumber } from "./check.ts";
import { mean } from "./describe.ts";
import { studentT } from "./distributions.ts";
import { Matrix, qr } from "./matrix.ts";
import type { Series } from "./types.ts";

export type CovarianceKind =
  // Errors are independent with one variance.
  | "classic"
  // Independent, each with its own variance (White). hc3 is the one to use
  // below a few hundred rows: the others are too small there.
  | "hc0"
  | "hc1"
  | "hc2"
  | "hc3"
  // Correlated over time as well (Newey and West, Bartlett weights).
  | { readonly hacLag: number };

export type Regression = {
  readonly coefficients: Float64Array;
  readonly standardErrors: Float64Array;
  readonly tStatistics: Float64Array;
  // Two-sided, from Student's t with `freedom` degrees of freedom.
  readonly pValues: Float64Array;
  readonly covariance: Matrix;
  readonly residuals: Float64Array;
  readonly residualVariance: number;
  readonly freedom: number;
  // Against the mean of y, so it means something only with an intercept.
  readonly rSquared: number;
  readonly logLikelihood: number;
};

// Least squares of y on the columns of x. An intercept is a column of ones
// that the caller puts there.
export function ols(
  x: Matrix,
  y: Series,
  kind: CovarianceKind = "classic",
): Regression {
  const target = finiteSeries(y, "y");
  const n = x.rows;
  const k = x.columns;
  if (target.length !== n) {
    throw invalid(`y has ${target.length} values and x has ${n} rows`);
  }
  if (n <= k) throw invalid(`${n} rows cannot fit ${k} coefficients`);
  const { q, r } = qr(x);
  const inverse = invertUpper(r);
  const projected = q.transpose().apply(target);
  const coefficients = inverse.apply(projected);
  const fitted = x.apply(coefficients);
  const residuals = target.map((value, row) => value - (fitted[row] as number));
  const freedom = n - k;
  let squares = 0;
  for (const value of residuals) squares += value * value;
  const residualVariance = squares / freedom;

  const covariance =
    kind === "classic"
      ? scaled(inverse.multiply(inverse.transpose()), residualVariance)
      : sandwich(inverse, scores(q, residuals, kind), kind);

  const standardErrors = new Float64Array(k);
  const tStatistics = new Float64Array(k);
  const pValues = new Float64Array(k);
  const t = studentT(freedom);
  for (let index = 0; index < k; index += 1) {
    const error = Math.sqrt(covariance.get(index, index));
    const statistic = (coefficients[index] as number) / error;
    standardErrors[index] = error;
    tStatistics[index] = statistic;
    pValues[index] = Number.isNaN(statistic)
      ? 1
      : Math.min(1, 2 * t.sf(Math.abs(statistic)));
  }

  const centre = mean(target);
  let total = 0;
  for (const value of target) total += (value - centre) ** 2;
  return {
    coefficients,
    standardErrors,
    tStatistics,
    pValues,
    covariance,
    residuals,
    residualVariance,
    freedom,
    rSquared: total === 0 ? 0 : 1 - squares / total,
    logLikelihood: (-n / 2) * (Math.log((2 * Math.PI * squares) / n) + 1),
  };
}

function invertUpper(r: Matrix): Matrix {
  const size = r.rows;
  let largest = 0;
  for (let index = 0; index < size; index += 1) {
    largest = Math.max(largest, r.get(index, index));
  }
  const inverse = new Matrix(size, size);
  for (let column = 0; column < size; column += 1) {
    if (!(r.get(column, column) > 1e-12 * largest)) {
      throw invalid(
        `column ${column} of x is a combination of the ones before it`,
      );
    }
    inverse.set(column, column, 1 / r.get(column, column));
    for (let row = column - 1; row >= 0; row -= 1) {
      let sum = 0;
      for (let k = row + 1; k <= column; k += 1) {
        sum += r.get(row, k) * inverse.get(k, column);
      }
      inverse.set(row, column, -sum / r.get(row, row));
    }
  }
  return inverse;
}

function scaled(matrix: Matrix, factor: number): Matrix {
  return new Matrix(
    matrix.rows,
    matrix.columns,
    matrix.data.map((value) => value * factor),
  );
}

// Rows of Q times the residual of that row. Working in Q and not in X keeps
// X'X out of it: (X'X)^-1 X' = R^-1 Q'.
function scores(
  q: Matrix,
  residuals: Float64Array,
  kind: CovarianceKind,
): Matrix {
  const { rows, columns } = q;
  const result = new Matrix(rows, columns);
  for (let row = 0; row < rows; row += 1) {
    let leverage = 0;
    for (let k = 0; k < columns; k += 1) leverage += q.get(row, k) ** 2;
    let factor = residuals[row] as number;
    if (kind === "hc1") factor *= Math.sqrt(rows / (rows - columns));
    if (kind === "hc2" || kind === "hc3") {
      const left = 1 - leverage;
      if (left < 1e-12) {
        throw invalid(
          `row ${row} alone decides a coefficient, so ${kind}` +
            " has no variance for it",
        );
      }
      factor /= kind === "hc2" ? Math.sqrt(left) : left;
    }
    for (let k = 0; k < columns; k += 1) {
      result.set(row, k, factor * q.get(row, k));
    }
  }
  return result;
}

function sandwich(
  inverse: Matrix,
  score: Matrix,
  kind: CovarianceKind,
): Matrix {
  const { rows, columns } = score;
  const meat = score.transpose().multiply(score);
  if (typeof kind === "object") {
    const lag = wholeNumber(kind.hacLag, "hacLag");
    if (lag >= rows) throw invalid(`lag ${lag} needs more than ${rows} rows`);
    for (let back = 1; back <= lag; back += 1) {
      const weight = 1 - back / (lag + 1);
      for (let i = 0; i < columns; i += 1) {
        for (let j = 0; j < columns; j += 1) {
          let sum = 0;
          for (let t = back; t < rows; t += 1) {
            sum +=
              score.get(t, i) * score.get(t - back, j) +
              score.get(t - back, i) * score.get(t, j);
          }
          meat.set(i, j, meat.get(i, j) + weight * sum);
        }
      }
    }
  }
  return inverse.multiply(meat).multiply(inverse.transpose());
}

export function coefficientInterval(
  fit: Regression,
  index: number,
  level = 0.95,
): { readonly low: number; readonly high: number; readonly level: number } {
  openUnit(level, "level");
  const value = fit.coefficients[index];
  const error = fit.standardErrors[index];
  if (value === undefined || error === undefined) {
    throw invalid(`there is no coefficient ${index}`);
  }
  const reach = studentT(fit.freedom).upperQuantile((1 - level) / 2) * error;
  return { low: value - reach, high: value + reach, level };
}
