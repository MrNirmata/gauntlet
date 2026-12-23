import { decoders as d } from "../../base/decode.ts";
import { GauntletError } from "../../base/errors.ts";
import type { Prng } from "../../base/prng.ts";
import { mean, variance } from "../../stats/index.ts";
import { loadState, type SavedModel, saveModel, vector } from "./model.ts";

export type HmmOptions = {
  readonly states: number;
  readonly prng: Prng;
  // Baum-Welch finds the top of the hill it starts on.
  readonly starts?: number;
};

type State = {
  readonly initial: Float64Array;
  // Row by row: the chance of going from state i to state j.
  readonly transition: Float64Array;
  readonly means: Float64Array;
  readonly variances: Float64Array;
};

const MAX_STATES = 8;
const MAX_STARTS = 50;
const MAX_ITERATIONS = 500;
const TOLERANCE = 1e-8;

// Each value is normal with the mean and variance of the state the market is
// in, and the state is a Markov chain that nobody sees. States are in order of
// their variance, so state 0 is the calm one in every fit.
export class GaussianHmm {
  readonly kind = "hmm";
  readonly #state: State;
  readonly states: number;

  private constructor(state: State) {
    this.#state = state;
    this.states = state.means.length;
  }

  static fit(values: Float64Array, options: HmmOptions): GaussianHmm {
    const { states, prng } = options;
    const starts = options.starts ?? 4;
    if (
      !Number.isInteger(states) ||
      states < 2 ||
      states > MAX_STATES ||
      !Number.isInteger(starts) ||
      starts < 1 ||
      starts > MAX_STARTS
    ) {
      throw new GauntletError(
        "invalid-argument",
        `${states} states from ${starts} starts`,
      );
    }
    checkValues(values, 20 * states);
    const spread = variance(values);
    if (!(spread > 0)) {
      throw new GauntletError("invalid-argument", "the values do not vary");
    }
    // A state that closes in on one value has a likelihood without limit. The
    // floor keeps it from happening.
    const floor = spread * 1e-4;
    let best: { state: State; likelihood: number } | undefined;
    for (let start = 0; start < starts; start += 1) {
      const found = climb(
        values,
        firstGuess(values, spread, states, start === 0 ? undefined : prng),
        floor,
      );
      if (!best || found.likelihood > best.likelihood) best = found;
    }
    return new GaussianHmm(ordered((best as { state: State }).state));
  }

  static load(saved: SavedModel): GaussianHmm {
    const state = loadState(
      "hmm",
      saved,
      d.object({
        initial: vector,
        transition: vector,
        means: vector,
        variances: vector,
      }),
    );
    const k = state.means.length;
    if (
      k < 2 ||
      state.initial.length !== k ||
      state.variances.length !== k ||
      state.transition.length !== k * k
    ) {
      throw new GauntletError("corrupt", "the states do not fit together");
    }
    return new GaussianHmm(state);
  }

  get means(): Float64Array {
    return this.#state.means.slice();
  }

  get variances(): Float64Array {
    return this.#state.variances.slice();
  }

  transition(from: number, to: number): number {
    return this.#state.transition[from * this.states + to] as number;
  }

  logLikelihood(values: Float64Array): number {
    checkValues(values, 1);
    return forward(values, this.#state).likelihood;
  }

  // For each value, the chance of each state given that value and the ones
  // before it. This is all a decision may use. The smoothed probabilities,
  // which make the pretty charts, also know what came after, and this class
  // does not offer them.
  filter(values: Float64Array): Float64Array[] {
    checkValues(values, 1);
    const { alpha } = forward(values, this.#state);
    return Array.from({ length: values.length }, (_, t) => {
      const row = alpha.slice(t * this.states, (t + 1) * this.states);
      const total = logSum(row);
      return row.map((value) => Math.exp(value - total));
    });
  }

  // Mean and variance of the next value given all of `past`.
  predict(past: Float64Array): {
    readonly mean: number;
    readonly variance: number;
    readonly probabilities: Float64Array;
    // The log of the density at a value.
    logDensity(value: number): number;
  } {
    const now = this.filter(past).at(-1) as Float64Array;
    const next = new Float64Array(this.states);
    now.forEach((share, from) => {
      for (let to = 0; to < this.states; to += 1) {
        next[to] = (next[to] as number) + share * this.transition(from, to);
      }
    });
    const { means, variances } = this.#state;
    const centre = next.reduce(
      (sum, share, k) => sum + share * (means[k] as number),
      0,
    );
    return {
      mean: centre,
      variance: next.reduce(
        (sum, share, k) =>
          sum +
          share *
            ((variances[k] as number) + ((means[k] as number) - centre) ** 2),
        0,
      ),
      probabilities: next,
      logDensity: (value) =>
        logSum(
          next.map(
            (share, k) =>
              Math.log(share) +
              logNormal(value, means[k] as number, variances[k] as number),
          ),
        ),
    };
  }

  save(): SavedModel {
    const { initial, transition, means, variances } = this.#state;
    return saveModel("hmm", {
      initial: [...initial],
      transition: [...transition],
      means: [...means],
      variances: [...variances],
    });
  }
}

function checkValues(values: Float64Array, least: number): void {
  if (values.length < least) {
    throw new GauntletError(
      "invalid-argument",
      `${values.length} values, and it takes ${least}`,
    );
  }
  if (!values.every(Number.isFinite)) {
    throw new GauntletError("invalid-argument", "the values have a hole");
  }
}

function logNormal(x: number, centre: number, spread: number): number {
  return -(Math.log(2 * Math.PI * spread) + (x - centre) ** 2 / spread) / 2;
}

function logSum(values: Float64Array): number {
  let top = Number.NEGATIVE_INFINITY;
  for (const value of values) if (value > top) top = value;
  if (top === Number.NEGATIVE_INFINITY) return top;
  let sum = 0;
  for (const value of values) sum += Math.exp(value - top);
  return top + Math.log(sum);
}

// Variances spread around that of the sample, long stays, no opinion on the
// means. Later starts are drawn.
function firstGuess(
  values: Float64Array,
  spread: number,
  k: number,
  prng: Prng | undefined,
): State {
  const centre = mean(values);
  const stay = prng ? prng.between(0.7, 0.99) : 0.95;
  const transition = new Float64Array(k * k).fill((1 - stay) / (k - 1));
  for (let i = 0; i < k; i += 1) transition[i * k + i] = stay;
  return {
    initial: new Float64Array(k).fill(1 / k),
    transition,
    means: Float64Array.from(
      { length: k },
      () => centre + (prng ? prng.normal(0, Math.sqrt(spread) / 2) : 0),
    ),
    variances: Float64Array.from({ length: k }, (_, i) =>
      prng
        ? spread * Math.exp(prng.normal(0, 1))
        : spread * 4 ** ((2 * i) / (k - 1) - 1),
    ),
  };
}

// alpha[t, k] is the log of the joint density of the values up to t and state
// k at t. In logs a year of hours does not underflow.
function forward(
  values: Float64Array,
  { initial, transition, means, variances }: State,
): { alpha: Float64Array; likelihood: number } {
  const k = means.length;
  const alpha = new Float64Array(values.length * k);
  const steps = transition.map(Math.log);
  const terms = new Float64Array(k);
  values.forEach((value, t) => {
    for (let j = 0; j < k; j += 1) {
      for (let i = 0; i < k; i += 1) {
        terms[i] =
          t === 0
            ? i === j
              ? Math.log(initial[j] as number)
              : Number.NEGATIVE_INFINITY
            : (alpha[(t - 1) * k + i] as number) + (steps[i * k + j] as number);
      }
      alpha[t * k + j] =
        logSum(terms) +
        logNormal(value, means[j] as number, variances[j] as number);
    }
  });
  return { alpha, likelihood: logSum(alpha.slice(-k)) };
}

// Baum-Welch. Each turn cannot lower the likelihood.
function climb(
  values: Float64Array,
  start: State,
  floor: number,
): { state: State; likelihood: number } {
  const n = values.length;
  const k = start.means.length;
  let state = start;
  let { alpha, likelihood } = forward(values, state);
  for (let turn = 0; turn < MAX_ITERATIONS; turn += 1) {
    const steps = state.transition.map(Math.log);
    const { means, variances } = state;
    const gamma = new Float64Array(n * k);
    const moves = new Float64Array(k * k);
    let after = new Float64Array(k);
    const terms = new Float64Array(k);
    for (let t = n - 1; t >= 0; t -= 1) {
      if (t < n - 1) {
        const next = values[t + 1] as number;
        const ahead = Float64Array.from(
          { length: k },
          (_, j) =>
            (after[j] as number) +
            logNormal(next, means[j] as number, variances[j] as number),
        );
        const now = new Float64Array(k);
        for (let i = 0; i < k; i += 1) {
          for (let j = 0; j < k; j += 1) {
            const step = (steps[i * k + j] as number) + (ahead[j] as number);
            terms[j] = step;
            moves[i * k + j] =
              (moves[i * k + j] as number) +
              Math.exp((alpha[t * k + i] as number) + step - likelihood);
          }
          now[i] = logSum(terms);
        }
        after = now;
      }
      for (let i = 0; i < k; i += 1) {
        gamma[t * k + i] = Math.exp(
          (alpha[t * k + i] as number) + (after[i] as number) - likelihood,
        );
      }
    }
    state = maximize(values, gamma, moves, k, floor, state);
    const next = forward(values, state);
    const gained = next.likelihood - likelihood;
    ({ alpha, likelihood } = next);
    if (gained < TOLERANCE * Math.abs(likelihood)) break;
  }
  return { state, likelihood };
}

function maximize(
  values: Float64Array,
  gamma: Float64Array,
  moves: Float64Array,
  k: number,
  floor: number,
  before: State,
): State {
  const means = before.means.slice();
  const variances = before.variances.slice();
  const transition = before.transition.slice();
  for (let j = 0; j < k; j += 1) {
    let weight = 0;
    let sum = 0;
    values.forEach((value, t) => {
      const share = gamma[t * k + j] as number;
      weight += share;
      sum += share * value;
    });
    // A state nobody is ever in keeps its parameters.
    if (!(weight > 1e-8)) continue;
    const centre = sum / weight;
    let squares = 0;
    values.forEach((value, t) => {
      squares += (gamma[t * k + j] as number) * (value - centre) ** 2;
    });
    means[j] = centre;
    variances[j] = Math.max(floor, squares / weight);
    const row = moves.subarray(j * k, (j + 1) * k);
    const out = row.reduce((a, b) => a + b, 0);
    if (out > 0) {
      row.forEach((value, to) => {
        transition[j * k + to] = value / out;
      });
    }
  }
  const total = gamma.subarray(0, k).reduce((a, b) => a + b, 0);
  return {
    initial: gamma.slice(0, k).map((value) => value / total),
    transition,
    means,
    variances,
  };
}

function ordered(state: State): State {
  const k = state.means.length;
  const order = Array.from({ length: k }, (_, i) => i).sort(
    (a, b) => (state.variances[a] as number) - (state.variances[b] as number),
  );
  const pick = (values: Float64Array): Float64Array =>
    Float64Array.from(order, (i) => values[i] as number);
  return {
    initial: pick(state.initial),
    means: pick(state.means),
    variances: pick(state.variances),
    transition: Float64Array.from(
      order.flatMap((i) =>
        order.map((j) => state.transition[i * k + j] as number),
      ),
    ),
  };
}
