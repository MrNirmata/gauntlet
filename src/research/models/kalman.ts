import { decoders as d } from "../../base/decode.ts";
import { GauntletError } from "../../base/errors.ts";
import { mean, variance } from "../../stats/index.ts";
import { loadState, type SavedModel, saveModel } from "./model.ts";
import { minimize, withGradient } from "./optimise.ts";

export type KalmanStep = {
  // What was expected of this value before it was seen, and how far off that
  // could be.
  readonly forecast: number;
  readonly forecastVariance: number;
  // The hidden number after it was seen.
  readonly state: number;
  readonly stateVariance: number;
};

type Noise = {
  // Variance of what is added to each observation.
  readonly observation: number;
  // Variance of the step the hidden number takes between two of them.
  readonly drift: number;
};

// y[t] = x[t] s[t] + noise, where s follows a random walk. With x at 1 it is
// the local level model: a price that is seen through noise. With x the
// return of the market it is a beta that changes over time.
export class KalmanFilter {
  readonly kind = "kalman";
  readonly observation: number;
  readonly drift: number;
  readonly start: number;
  readonly startVariance: number;

  private constructor(
    state: Noise & { readonly start: number; readonly startVariance: number },
  ) {
    this.observation = state.observation;
    this.drift = state.drift;
    this.start = state.start;
    this.startVariance = state.startVariance;
  }

  // The two variances with the highest likelihood of the one-step errors. The
  // search runs over their logs.
  static fit(y: Float64Array, x?: Float64Array): KalmanFilter {
    check(y, x, 20);
    const loads = x ?? new Float64Array(y.length).fill(1);
    const power = mean(loads.map((value) => value ** 2));
    const steps = y.slice(1).map((value, t) => value - (y[t] as number));
    const size = x ? variance(y) : Math.max(variance(steps), 1e-300);
    if (!(power > 0 && size > 0)) {
      throw new GauntletError("invalid-argument", "the series do not vary");
    }
    // Nothing is known of the start, and a wide prior says so.
    const start = x ? 0 : (y[0] as number);
    const startVariance = (1e4 * size) / power;
    const make = (at: ArrayLike<number>): KalmanFilter =>
      new KalmanFilter({
        observation: size * Math.exp(at[0] as number),
        drift: (size / power) * Math.exp(at[1] as number),
        start,
        startVariance,
      });
    const objective = withGradient((at) => {
      // Past e^-30 a variance is zero for all purposes, and the likelihood is
      // flat there. The pull back keeps the search from walking on for ever.
      const far = at.reduce(
        (sum, value) => sum + Math.max(0, Math.abs(value) - 30) ** 2,
        0,
      );
      return -make(at).logLikelihood(y, loads) / y.length + far;
    });
    const found = [
      [-1, -1],
      [0, -6],
    ].map((from) => minimize(objective, from));
    const best = found.reduce((a, b) => (b.value < a.value ? b : a));
    return make(best.x);
  }

  static load(saved: SavedModel): KalmanFilter {
    const size = d.number({ min: 0 });
    return new KalmanFilter(
      loadState(
        "kalman",
        saved,
        d.object({
          observation: size,
          drift: size,
          start: d.number(),
          startVariance: size,
        }),
      ),
    );
  }

  // Each step uses only what came up to it. There is no smoother here.
  filter(y: Float64Array, x?: Float64Array): KalmanStep[] {
    check(y, x, 1);
    let state = this.start;
    let spread = this.startVariance;
    return Array.from(y, (value, t) => {
      const load = x ? (x[t] as number) : 1;
      if (t > 0) spread += this.drift;
      const forecast = load * state;
      const forecastVariance = load * load * spread + this.observation;
      const gain =
        forecastVariance > 0 ? (spread * load) / forecastVariance : 0;
      state += gain * (value - forecast);
      spread *= 1 - gain * load;
      return { forecast, forecastVariance, state, stateVariance: spread };
    });
  }

  // The hidden number at the next step.
  predict(y: Float64Array, x?: Float64Array): number {
    return (this.filter(y, x).at(-1) as KalmanStep).state;
  }

  logLikelihood(y: Float64Array, x?: Float64Array): number {
    let sum = 0;
    // The first error is about the prior and says nothing of the noise.
    for (const [t, step] of this.filter(y, x).entries()) {
      if (t === 0) continue;
      const error = (y[t] as number) - step.forecast;
      sum -=
        (Math.log(2 * Math.PI * step.forecastVariance) +
          error ** 2 / step.forecastVariance) /
        2;
    }
    return sum;
  }

  save(): SavedModel {
    const { observation, drift, start, startVariance } = this;
    return saveModel("kalman", { observation, drift, start, startVariance });
  }
}

function check(
  y: Float64Array,
  x: Float64Array | undefined,
  least: number,
): void {
  if (y.length < least || (x && x.length !== y.length)) {
    throw new GauntletError(
      "invalid-argument",
      `${y.length} values with ${x?.length ?? y.length} regressors, and it takes ${least}`,
    );
  }
  if (!y.every(Number.isFinite) || (x && !x.every(Number.isFinite))) {
    throw new GauntletError("invalid-argument", "the series have a hole");
  }
}
