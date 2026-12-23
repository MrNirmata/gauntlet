import { decoders as d } from "../../base/decode.ts";
import { GauntletError } from "../../base/errors.ts";
import { Matrix, mean, ols } from "../../stats/index.ts";
import {
  loadState,
  qlike,
  type SavedModel,
  saveModel,
  vector,
} from "./model.ts";
import { goldenSection, minimize, type Objective } from "./optimise.ts";

// Three forecasts of the variance of the next bars. HAR works on realized
// variances, the other two on returns. All variances are per bar.

export type VarianceModel = {
  readonly kind: string;
  // Forecasts the mean variance per bar of the `horizon` bars that follow the
  // last value of `past`.
  forecast(past: Float64Array, horizon: number): number;
  save(): SavedModel;
};

function requireLength(
  values: Float64Array,
  least: number,
  what: string,
): void {
  if (values.length < least) {
    throw new GauntletError(
      "invalid-argument",
      `${what} has ${values.length} values and needs ${least}`,
    );
  }
  if (!values.every(Number.isFinite)) {
    throw new GauntletError("invalid-argument", `${what} has a hole in it`);
  }
}

export type HarOptions = {
  // The averages it regresses on, in bars. The paper uses a day, a week and a
  // month of daily values.
  readonly windows: readonly number[];
  readonly horizon: number;
};

// Corsi (2009): the variance ahead is a line in the averages over a short, a
// middle, and a long window. Three numbers that together act like a long
// memory.
export class HarVariance implements VarianceModel {
  readonly kind = "har";
  readonly windows: readonly number[];
  readonly horizon: number;
  readonly coefficients: Float64Array;
  // The range of what it was fitted on. A line can go below zero, and a
  // forecast outside anything seen is put back to the edge.
  readonly low: number;
  readonly high: number;

  private constructor(state: {
    readonly windows: readonly number[];
    readonly horizon: number;
    readonly coefficients: Float64Array;
    readonly low: number;
    readonly high: number;
  }) {
    this.windows = state.windows;
    this.horizon = state.horizon;
    this.coefficients = state.coefficients;
    this.low = state.low;
    this.high = state.high;
  }

  static fit(variances: Float64Array, options: HarOptions): HarVariance {
    const { windows, horizon } = options;
    const longest = Math.max(...windows);
    if (
      windows.length === 0 ||
      [...windows, horizon].some((item) => !Number.isInteger(item) || item < 1)
    ) {
      throw new GauntletError("invalid-argument", "a window is a bar or more");
    }
    requireLength(
      variances,
      longest + horizon + 5 * (windows.length + 1),
      "the training part",
    );
    const sums = cumulative(variances);
    const rows: Float64Array[] = [];
    const ahead: number[] = [];
    for (let at = longest; at + horizon <= variances.length; at += 1) {
      rows.push(harRow(sums, at, windows));
      ahead.push(average(sums, at, at + horizon));
    }
    const fit = ols(Matrix.fromRows(rows), ahead);
    return new HarVariance({
      windows,
      horizon,
      coefficients: fit.coefficients,
      low: ahead.reduce((a, b) => Math.min(a, b)),
      high: ahead.reduce((a, b) => Math.max(a, b)),
    });
  }

  static load(saved: SavedModel): HarVariance {
    return new HarVariance(
      loadState(
        "har",
        saved,
        d.object({
          windows: d.array(d.integer({ min: 1 }), { min: 1 }),
          horizon: d.integer({ min: 1 }),
          coefficients: vector,
          low: d.number(),
          high: d.number(),
        }),
      ),
    );
  }

  forecast(past: Float64Array, horizon = this.horizon): number {
    if (horizon !== this.horizon) {
      throw new GauntletError(
        "invalid-argument",
        `this model was fitted for ${this.horizon} bars, not ${horizon}`,
      );
    }
    const longest = Math.max(...this.windows);
    const recent = past.slice(-longest);
    requireLength(recent, longest, "the past");
    const row = harRow(cumulative(recent), longest, this.windows);
    const value = row.reduce(
      (sum, item, index) => sum + item * (this.coefficients[index] as number),
      0,
    );
    return Math.min(this.high, Math.max(this.low, value));
  }

  save(): SavedModel {
    return saveModel("har", {
      windows: this.windows,
      horizon: this.horizon,
      coefficients: [...this.coefficients],
      low: this.low,
      high: this.high,
    });
  }
}

function cumulative(values: Float64Array): Float64Array {
  const sums = new Float64Array(values.length + 1);
  values.forEach((value, index) => {
    sums[index + 1] = (sums[index] as number) + value;
  });
  return sums;
}

function average(sums: Float64Array, from: number, to: number): number {
  return ((sums[to] as number) - (sums[from] as number)) / (to - from);
}

function harRow(
  sums: Float64Array,
  at: number,
  windows: readonly number[],
): Float64Array {
  return Float64Array.from([
    1,
    ...windows.map((window) => average(sums, at - window, at)),
  ]);
}

const MAX_PERSISTENCE = 0.9999;
const MIN_GARCH = 100;

// GARCH(1,1): h[t] = omega + alpha e[t-1]^2 + beta h[t-1]. Fitted by Gaussian
// likelihood, which finds the right parameters for other tails too as long as
// the variance is right (Bollerslev and Wooldridge, 1992).
export class GarchVariance implements VarianceModel {
  readonly kind = "garch";
  readonly mean: number;
  readonly omega: number;
  readonly alpha: number;
  readonly beta: number;
  // h before the first bar.
  readonly start: number;

  private constructor(state: {
    readonly mean: number;
    readonly omega: number;
    readonly alpha: number;
    readonly beta: number;
    readonly start: number;
  }) {
    this.mean = state.mean;
    this.omega = state.omega;
    this.alpha = state.alpha;
    this.beta = state.beta;
    this.start = state.start;
  }

  static fit(returns: Float64Array): GarchVariance {
    requireLength(returns, MIN_GARCH, "the training part");
    const centre = mean(returns);
    const shocks = returns.map((value) => value - centre);
    const level = mean(shocks.map((value) => value ** 2));
    if (!(level > 0)) {
      throw new GauntletError("invalid-argument", "the returns do not vary");
    }
    // In units of the sample variance all three parameters are near one, and
    // the search takes even steps.
    const scaled = shocks.map((value) => value / Math.sqrt(level));
    const objective = garchObjective(scaled);
    // The likelihood is flat along alpha + beta, so one start is not enough.
    let best: ReturnType<typeof minimize> | undefined;
    for (const [persistence, share] of [
      [0.95, 0.08],
      [0.8, 0.2],
      [0.98, 0.03],
    ] as const) {
      const found = minimize(objective, [
        Math.log(1 - persistence),
        logit(persistence / MAX_PERSISTENCE),
        logit(share),
      ]);
      if (!best || found.value < best.value) best = found;
    }
    const { omega, alpha, beta } = garchParameters(
      (best as ReturnType<typeof minimize>).x,
    );
    return new GarchVariance({
      mean: centre,
      omega: omega * level,
      alpha,
      beta,
      start: level,
    });
  }

  static load(saved: SavedModel): GarchVariance {
    const share = d.number({ min: 0, max: 1 });
    return new GarchVariance(
      loadState(
        "garch",
        saved,
        d.object({
          mean: d.number(),
          omega: d.number({ min: 0 }),
          alpha: share,
          beta: share,
          start: d.number({ min: 0 }),
        }),
      ),
    );
  }

  // Mean reversion of the variance toward omega / (1 - alpha - beta), averaged
  // over the horizon.
  forecast(past: Float64Array, horizon: number): number {
    requireLength(past, 1, "the past");
    let h = this.start;
    for (const value of past) {
      h = this.omega + this.alpha * (value - this.mean) ** 2 + this.beta * h;
    }
    const persistence = this.alpha + this.beta;
    const level = this.omega / (1 - persistence);
    const kept = (1 - persistence ** horizon) / (horizon * (1 - persistence));
    return level + (h - level) * kept;
  }

  save(): SavedModel {
    const { mean: centre, omega, alpha, beta, start } = this;
    return saveModel("garch", { mean: centre, omega, alpha, beta, start });
  }
}

function logit(p: number): number {
  return Math.log(p / (1 - p));
}

function logistic(x: number): number {
  return 1 / (1 + Math.exp(-x));
}

// The search runs over log omega, the logit of alpha + beta, and the logit of
// alpha's share of it, where every point is a valid model.
function garchParameters(x: ArrayLike<number>) {
  const omega = Math.exp(x[0] as number);
  const persistence = MAX_PERSISTENCE * logistic(x[1] as number);
  const share = logistic(x[2] as number);
  return {
    omega,
    persistence,
    share,
    alpha: persistence * share,
    beta: persistence * (1 - share),
  };
}

// The mean negative log-likelihood, up to a constant, with its gradient by the
// recursion of the derivatives of h.
export function garchObjective(shocks: Float64Array): Objective {
  return (x) => {
    const { omega, persistence, share, alpha, beta } = garchParameters(x);
    let h = 1;
    const dh = [0, 0, 0] as [number, number, number];
    const sum = [0, 0, 0] as [number, number, number];
    let value = 0;
    let before = 1;
    for (const shock of shocks) {
      dh[0] = 1 + beta * dh[0];
      dh[1] = before + beta * dh[1];
      dh[2] = h + beta * dh[2];
      h = omega + alpha * before + beta * h;
      const square = shock * shock;
      value += (Math.log(h) + square / h) / 2;
      const pull = (1 - square / h) / (2 * h);
      sum[0] += pull * dh[0];
      sum[1] += pull * dh[1];
      sum[2] += pull * dh[2];
      before = square;
    }
    const n = shocks.length;
    const [toOmega, toAlpha, toBeta] = sum;
    const byPersistence = persistence * (1 - persistence / MAX_PERSISTENCE);
    const byShare = persistence * share * (1 - share);
    return {
      value: value / n,
      gradient: Float64Array.from([
        (toOmega * omega) / n,
        ((toAlpha * share + toBeta * (1 - share)) * byPersistence) / n,
        ((toAlpha - toBeta) * byShare) / n,
      ]),
    };
  };
}

// Weight (1 - decay) decay^age on each squared return. The forecast is the
// same for every horizon.
export class EwmaVariance implements VarianceModel {
  readonly kind = "ewma";
  readonly decay: number;
  readonly start: number;

  private constructor(state: {
    readonly decay: number;
    readonly start: number;
  }) {
    this.decay = state.decay;
    this.start = state.start;
  }

  // The decay with the lowest QLIKE one step ahead. A return of exactly zero
  // has no QLIKE and is passed over.
  static fit(returns: Float64Array): EwmaVariance {
    requireLength(returns, MIN_GARCH, "the training part");
    const start = mean(returns.map((value) => value ** 2));
    if (!(start > 0)) {
      throw new GauntletError("invalid-argument", "the returns do not vary");
    }
    const loss = (decay: number): number => {
      let h = start;
      let sum = 0;
      for (const value of returns) {
        const square = value ** 2;
        if (square > 0) sum += qlike(square, h);
        h = decay * h + (1 - decay) * square;
      }
      return sum;
    };
    return new EwmaVariance({ decay: goldenSection(loss, 0.5, 0.9999), start });
  }

  static load(saved: SavedModel): EwmaVariance {
    return new EwmaVariance(
      loadState(
        "ewma",
        saved,
        d.object({
          decay: d.number({ min: 0, max: 1 }),
          start: d.number({ min: 0 }),
        }),
      ),
    );
  }

  forecast(past: Float64Array): number {
    let h = this.start;
    for (const value of past)
      h = this.decay * h + (1 - this.decay) * value ** 2;
    return h;
  }

  save(): SavedModel {
    return saveModel("ewma", { decay: this.decay, start: this.start });
  }
}
