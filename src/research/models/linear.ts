import { decoders as d } from "../../base/decode.ts";
import { GauntletError } from "../../base/errors.ts";
import { cholesky, Matrix, solveCholesky } from "../../stats/index.ts";
import { loadState, type SavedModel, saveModel, vector } from "./model.ts";

export type Sample = {
  readonly x: Matrix;
  readonly y: Float64Array;
  // Relative. All equal when it is left out.
  readonly weights?: Float64Array;
};

// Weights that add up to one.
export function shares(sample: Sample): Float64Array {
  const { x, y, weights } = sample;
  if (y.length !== x.rows || (weights && weights.length !== x.rows)) {
    throw new GauntletError(
      "invalid-argument",
      `${x.rows} rows with ${y.length} targets and ${weights?.length ?? x.rows} weights`,
    );
  }
  if (!x.data.every(Number.isFinite) || !y.every(Number.isFinite)) {
    throw new GauntletError("invalid-argument", "a training row has a hole");
  }
  const raw = weights ?? new Float64Array(x.rows).fill(1);
  const total = raw.reduce((sum, value) => sum + value, 0);
  if (!(total > 0) || raw.some((value) => !(value >= 0))) {
    throw new GauntletError("invalid-argument", "the weights are not weights");
  }
  return raw.map((value) => value / total);
}

export type Standardized = {
  readonly rows: Matrix;
  readonly centre: Float64Array;
  readonly scale: Float64Array;
};

// A penalty treats coefficients alike, so the columns need one scale. It is
// that of the training rows, and stays with the model. A column that does not
// vary gets a scale of 1 and a coefficient of 0.
export function standardize(x: Matrix, share: Float64Array): Standardized {
  const centre = new Float64Array(x.columns);
  const scale = new Float64Array(x.columns);
  const rows = x.copy();
  for (let j = 0; j < x.columns; j += 1) {
    const column = x.column(j);
    let middle = 0;
    column.forEach((value, i) => {
      middle += (share[i] as number) * value;
    });
    let spread = 0;
    column.forEach((value, i) => {
      spread += (share[i] as number) * (value - middle) ** 2;
    });
    const deviation = Math.sqrt(spread);
    centre[j] = middle;
    scale[j] = deviation > 1e-12 * Math.abs(middle) ? deviation : 1;
    column.forEach((value, i) => {
      rows.set(i, j, (value - middle) / (scale[j] as number));
    });
  }
  return { rows, centre, scale };
}

const linearState = d.object({
  intercept: d.number(),
  coefficients: vector,
});

// A line, in the units of the data. Ridge and the elastic net differ only in
// how they find it.
export class LinearModel {
  readonly kind = "linear";
  readonly intercept: number;
  readonly coefficients: Float64Array;

  constructor(state: {
    readonly intercept: number;
    readonly coefficients: Float64Array;
  }) {
    this.intercept = state.intercept;
    this.coefficients = state.coefficients;
  }

  static load(saved: SavedModel): LinearModel {
    return new LinearModel(loadState("linear", saved, linearState));
  }

  predict(row: ArrayLike<number>): number {
    if (row.length !== this.coefficients.length) {
      throw new GauntletError(
        "invalid-argument",
        `a row of ${row.length} for ${this.coefficients.length} coefficients`,
      );
    }
    return this.coefficients.reduce(
      (sum, value, j) => sum + value * (row[j] as number),
      this.intercept,
    );
  }

  save(): SavedModel {
    return saveModel("linear", {
      intercept: this.intercept,
      coefficients: [...this.coefficients],
    });
  }
}

function weightedMean(values: Float64Array, share: Float64Array): number {
  return values.reduce(
    (sum, value, i) => sum + value * (share[i] as number),
    0,
  );
}

function unscale(
  beta: Float64Array,
  { centre, scale }: Standardized,
  middle: number,
): LinearModel {
  const coefficients = beta.map((value, j) => value / (scale[j] as number));
  const intercept = coefficients.reduce(
    (sum, value, j) => sum - value * (centre[j] as number),
    middle,
  );
  return new LinearModel({ intercept, coefficients });
}

// Lowest mean squared error plus penalty * |b|^2 over standardized columns.
// The intercept is not penalized.
export function fitRidge(sample: Sample, penalty: number): LinearModel {
  if (!(penalty >= 0)) {
    throw new GauntletError("invalid-argument", `a penalty of ${penalty}`);
  }
  const share = shares(sample);
  const scaled = standardize(sample.x, share);
  const middle = weightedMean(sample.y, share);
  const k = sample.x.columns;
  const gram = new Matrix(k, k);
  const right = new Float64Array(k);
  for (let i = 0; i < sample.x.rows; i += 1) {
    const weight = share[i] as number;
    const row = scaled.rows.row(i);
    for (let a = 0; a < k; a += 1) {
      const value = weight * (row[a] as number);
      right[a] =
        (right[a] as number) + value * ((sample.y[i] as number) - middle);
      for (let b = 0; b <= a; b += 1) {
        gram.set(a, b, gram.get(a, b) + value * (row[b] as number));
      }
    }
  }
  for (let a = 0; a < k; a += 1) {
    for (let b = 0; b < a; b += 1) gram.set(b, a, gram.get(a, b));
    // A column that does not vary has no row in the equations but this one.
    gram.set(a, a, gram.get(a, a) + penalty || 1);
  }
  return unscale(solveCholesky(cholesky(gram), right), scaled, middle);
}

export type ElasticNetOptions = {
  readonly penalty: number;
  // 1 is the lasso and 0 is ridge.
  readonly l1Share: number;
};

const MAX_SWEEPS = 10_000;

// Coordinate descent (Friedman, Hastie and Tibshirani, 2010) on
// half the mean squared error + penalty * (l1Share |b|_1 + (1 - l1Share) |b|^2 / 2)
// over standardized columns. Note the halves, which fitRidge does not have.
export function fitElasticNet(
  sample: Sample,
  options: ElasticNetOptions,
): LinearModel {
  const { penalty, l1Share } = options;
  if (!(penalty >= 0) || !(l1Share >= 0 && l1Share <= 1)) {
    throw new GauntletError(
      "invalid-argument",
      `a penalty of ${penalty} with a share of ${l1Share}`,
    );
  }
  const share = shares(sample);
  const scaled = standardize(sample.x, share);
  const middle = weightedMean(sample.y, share);
  const k = sample.x.columns;
  const columns = Array.from({ length: k }, (_, j) => scaled.rows.column(j));
  const left = sample.y.map((value) => value - middle);
  const size = Math.sqrt(
    weightedMean(
      left.map((value) => value ** 2),
      share,
    ),
  );
  const beta = new Float64Array(k);
  const l1 = penalty * l1Share;
  const l2 = penalty * (1 - l1Share);
  for (let sweep = 0; ; sweep += 1) {
    if (sweep === MAX_SWEEPS) {
      throw new GauntletError(
        "limit-exceeded",
        "the elastic net did not settle. Raise the penalty",
      );
    }
    let largest = 0;
    columns.forEach((column, j) => {
      const old = beta[j] as number;
      let pull = 0;
      let power = 0;
      column.forEach((value, i) => {
        pull += (share[i] as number) * value * (left[i] as number);
        power += (share[i] as number) * value * value;
      });
      if (power === 0) return;
      pull += power * old;
      const cut = Math.sign(pull) * Math.max(0, Math.abs(pull) - l1);
      const next = cut / (power + l2);
      if (next === old) return;
      beta[j] = next;
      column.forEach((value, i) => {
        left[i] = (left[i] as number) - (next - old) * value;
      });
      largest = Math.max(largest, Math.abs(next - old));
    });
    if (largest <= 1e-10 * size) break;
  }
  return unscale(beta, scaled, middle);
}
