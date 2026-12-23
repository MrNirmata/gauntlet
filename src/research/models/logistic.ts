import { decoders as d } from "../../base/decode.ts";
import { GauntletError } from "../../base/errors.ts";
import { cholesky, Matrix, solveCholesky } from "../../stats/index.ts";
import { type Sample, shares, standardize } from "./linear.ts";
import { loadState, type SavedModel, saveModel, vector } from "./model.ts";

export function sigmoid(x: number): number {
  return x >= 0 ? 1 / (1 + Math.exp(-x)) : Math.exp(x) / (1 + Math.exp(x));
}

// -log of the probability given to what happened, exact for large scores.
export function logLoss(score: number, target: number): number {
  return (
    Math.max(score, 0) - score * target + Math.log1p(Math.exp(-Math.abs(score)))
  );
}

const MAX_STEPS = 200;

export class LogisticModel {
  readonly kind = "logistic";
  readonly intercept: number;
  readonly coefficients: Float64Array;

  private constructor(state: {
    readonly intercept: number;
    readonly coefficients: Float64Array;
  }) {
    this.intercept = state.intercept;
    this.coefficients = state.coefficients;
  }

  // Newton steps on the mean log loss plus penalty * |b|^2 / 2 over
  // standardized columns, halved until the loss falls. Targets are from 0 to
  // 1. With a penalty of 0 and classes that a line can separate there is no
  // solution, and that is an error.
  static fit(sample: Sample, penalty: number): LogisticModel {
    if (!(penalty >= 0)) {
      throw new GauntletError("invalid-argument", `a penalty of ${penalty}`);
    }
    if (sample.y.some((value) => !(value >= 0 && value <= 1))) {
      throw new GauntletError("invalid-argument", "a target is from 0 to 1");
    }
    const share = shares(sample);
    const { rows, centre, scale } = standardize(sample.x, share);
    const { y } = sample;
    const k = rows.columns;
    const score = (at: Float64Array, i: number): number => {
      let sum = at[0] as number;
      for (let j = 0; j < k; j += 1) {
        sum += (at[j + 1] as number) * rows.get(i, j);
      }
      return sum;
    };
    const lossAt = (at: Float64Array): number => {
      let sum = 0;
      for (let i = 0; i < rows.rows; i += 1) {
        sum += (share[i] as number) * logLoss(score(at, i), y[i] as number);
      }
      for (let j = 1; j <= k; j += 1) {
        sum += (penalty / 2) * (at[j] as number) ** 2;
      }
      return sum;
    };
    let beta = new Float64Array(k + 1);
    let loss = lossAt(beta);
    for (let step = 0; ; step += 1) {
      const gradient = new Float64Array(k + 1);
      const hessian = new Matrix(k + 1, k + 1);
      for (let i = 0; i < rows.rows; i += 1) {
        const p = sigmoid(score(beta, i));
        const pull = (share[i] as number) * (p - (y[i] as number));
        const curve = (share[i] as number) * p * (1 - p);
        for (let a = 0; a <= k; a += 1) {
          const left = a === 0 ? 1 : rows.get(i, a - 1);
          gradient[a] = (gradient[a] as number) + pull * left;
          for (let b = 0; b <= a; b += 1) {
            const right = b === 0 ? 1 : rows.get(i, b - 1);
            hessian.set(a, b, hessian.get(a, b) + curve * left * right);
          }
        }
      }
      for (let a = 0; a <= k; a += 1) {
        if (a > 0) {
          gradient[a] = (gradient[a] as number) + penalty * (beta[a] as number);
          hessian.set(a, a, hessian.get(a, a) + penalty || 1);
        }
        for (let b = 0; b < a; b += 1) hessian.set(b, a, hessian.get(a, b));
      }
      if (step === MAX_STEPS) throw unbounded();
      let move: Float64Array;
      try {
        move = solveCholesky(cholesky(hessian), gradient);
      } catch (error) {
        throw unbounded(error);
      }
      // Near a solution the steps vanish with the gradient. When a line
      // separates the classes the gradient vanishes too, and the steps keep
      // their length. So it is the step that says whether this is the end.
      const length = Math.max(...move.map(Math.abs));
      if (length < 1e-9) break;
      let size = 1;
      let next = beta.map((value, a) => value - (move[a] as number));
      let there = lossAt(next);
      while (!(there <= loss) && size > 1e-10) {
        size /= 2;
        next = beta.map((value, a) => value - size * (move[a] as number));
        there = lossAt(next);
      }
      // The loss cannot get lower in doubles.
      if (!(there < loss)) {
        if (length > 1e-3) throw unbounded();
        break;
      }
      beta = next;
      loss = there;
    }
    const coefficients = Float64Array.from(
      { length: k },
      (_, j) => (beta[j + 1] as number) / (scale[j] as number),
    );
    return new LogisticModel({
      coefficients,
      intercept: coefficients.reduce(
        (sum, value, j) => sum - value * (centre[j] as number),
        beta[0] as number,
      ),
    });
  }

  static load(saved: SavedModel): LogisticModel {
    return new LogisticModel(
      loadState(
        "logistic",
        saved,
        d.object({ intercept: d.number(), coefficients: vector }),
      ),
    );
  }

  // The log odds.
  score(row: ArrayLike<number>): number {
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

  predict(row: ArrayLike<number>): number {
    return sigmoid(this.score(row));
  }

  save(): SavedModel {
    return saveModel("logistic", {
      intercept: this.intercept,
      coefficients: [...this.coefficients],
    });
  }
}

function unbounded(cause?: unknown): GauntletError {
  return new GauntletError(
    "invalid-argument",
    "a line separates the classes, so the odds have no limit. Add a penalty",
    { cause },
  );
}

// Turns the scores of a classifier into probabilities. Fit it on rows the
// classifier has not seen.
export class PlattCalibration {
  readonly kind = "platt";
  readonly slope: number;
  readonly intercept: number;

  private constructor(state: {
    readonly slope: number;
    readonly intercept: number;
  }) {
    this.slope = state.slope;
    this.intercept = state.intercept;
  }

  // Platt (1999), with his smoothed targets, which keep the fit finite when
  // the scores separate the classes.
  static fit(scores: Float64Array, outcomes: Float64Array): PlattCalibration {
    checkOutcomes(scores, outcomes);
    const ones = outcomes.reduce((sum, value) => sum + value, 0);
    const zeros = outcomes.length - ones;
    const high = (ones + 1) / (ones + 2);
    const low = 1 / (zeros + 2);
    const model = LogisticModel.fit(
      {
        x: new Matrix(scores.length, 1, scores.slice()),
        y: outcomes.map((value) => (value === 1 ? high : low)),
      },
      0,
    );
    return new PlattCalibration({
      slope: model.coefficients[0] as number,
      intercept: model.intercept,
    });
  }

  static load(saved: SavedModel): PlattCalibration {
    return new PlattCalibration(
      loadState(
        "platt",
        saved,
        d.object({ slope: d.number(), intercept: d.number() }),
      ),
    );
  }

  predict(score: number): number {
    return sigmoid(this.slope * score + this.intercept);
  }

  save(): SavedModel {
    return saveModel("platt", { slope: this.slope, intercept: this.intercept });
  }
}

export class IsotonicCalibration {
  readonly kind = "isotonic";
  // Ascending scores and the probability at each. In between it is linear,
  // and outside it is flat.
  readonly scores: Float64Array;
  readonly values: Float64Array;

  private constructor(state: {
    readonly scores: Float64Array;
    readonly values: Float64Array;
  }) {
    this.scores = state.scores;
    this.values = state.values;
  }

  // The closest curve that never falls, by pooling neighbours that are in the
  // wrong order. It assumes nothing about the shape and needs some hundreds of
  // rows, where Platt needs some tens.
  static fit(
    scores: Float64Array,
    outcomes: Float64Array,
  ): IsotonicCalibration {
    checkOutcomes(scores, outcomes);
    const order = Array.from(scores, (_, index) => index).sort(
      (a, b) => (scores[a] as number) - (scores[b] as number),
    );
    type Block = { sum: number; count: number; low: number; high: number };
    const blocks: Block[] = [];
    for (const index of order) {
      const score = scores[index] as number;
      const outcome = outcomes[index] as number;
      const last = blocks.at(-1);
      // Rows with one score get one probability, whatever order they came in.
      if (last && last.low === score && last.high === score) {
        last.sum += outcome;
        last.count += 1;
      } else {
        blocks.push({ sum: outcome, count: 1, low: score, high: score });
      }
    }
    const pooled: Block[] = [];
    for (const block of blocks) {
      pooled.push(block);
      for (;;) {
        const [before, now] = pooled.slice(-2);
        if (!before || !now) break;
        if (before.sum / before.count < now.sum / now.count) break;
        pooled.splice(-2, 2, {
          sum: before.sum + now.sum,
          count: before.count + now.count,
          low: before.low,
          high: now.high,
        });
      }
    }
    const points = pooled.flatMap(({ sum, count, low, high }) =>
      low === high
        ? [[low, sum / count] as const]
        : [[low, sum / count] as const, [high, sum / count] as const],
    );
    return new IsotonicCalibration({
      scores: Float64Array.from(points, ([score]) => score),
      values: Float64Array.from(points, ([, value]) => value),
    });
  }

  static load(saved: SavedModel): IsotonicCalibration {
    return new IsotonicCalibration(
      loadState(
        "isotonic",
        saved,
        d.object({ scores: vector, values: vector }),
      ),
    );
  }

  predict(score: number): number {
    const { scores, values } = this;
    let above = 0;
    while (above < scores.length && (scores[above] as number) < score) {
      above += 1;
    }
    if (above === 0) return values[0] as number;
    if (above === scores.length) return values[above - 1] as number;
    const low = scores[above - 1] as number;
    const high = scores[above] as number;
    const share = (score - low) / (high - low);
    const from = values[above - 1] as number;
    return from + share * ((values[above] as number) - from);
  }

  save(): SavedModel {
    return saveModel("isotonic", {
      scores: [...this.scores],
      values: [...this.values],
    });
  }
}

function checkOutcomes(scores: Float64Array, outcomes: Float64Array): void {
  if (scores.length !== outcomes.length || scores.length < 2) {
    throw new GauntletError(
      "invalid-argument",
      `${scores.length} scores and ${outcomes.length} outcomes`,
    );
  }
  if (!scores.every(Number.isFinite)) {
    throw new GauntletError("invalid-argument", "a score is not a number");
  }
  if (outcomes.some((value) => value !== 0 && value !== 1)) {
    throw new GauntletError("invalid-argument", "an outcome is 0 or 1");
  }
}
