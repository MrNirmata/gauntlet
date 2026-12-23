import { GauntletError } from "../base/errors.ts";
import type { CandleSeries } from "../market/index.ts";
import type { LabelColumns } from "./leakage.ts";

export type Labels = LabelColumns & {
  readonly start: Uint32Array;
  readonly end: Uint32Array;
  // The simple return from entry to exit.
  readonly value: Float64Array;
};

function checkCount(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new GauntletError("invalid-argument", `${name} is ${value}`);
  }
}

class LabelList {
  readonly #start: number[] = [];
  readonly #end: number[] = [];
  readonly #value: number[] = [];

  add(start: number, end: number, value: number): void {
    this.#start.push(start);
    this.#end.push(end);
    this.#value.push(value);
  }

  done(): Labels {
    return {
      start: Uint32Array.from(this.#start),
      end: Uint32Array.from(this.#end),
      value: Float64Array.from(this.#value),
    };
  }
}

// What a position entered at the first open after the decision earns in
// `horizon` bars, open to open. Close to close would pay it for a move that
// was over when the decision was made. Bars with a missing price have no
// label.
export function horizonLabels(candles: CandleSeries, horizon: number): Labels {
  checkCount(horizon, "a horizon");
  const list = new LabelList();
  for (let bar = 0; bar + 1 + horizon < candles.length; bar += 1) {
    const exit = bar + 1 + horizon;
    const value =
      (candles.open[exit] as number) / (candles.open[bar + 1] as number) - 1;
    if (Number.isFinite(value) && Number.isFinite(candles.close[bar])) {
      list.add(bar, exit, value);
    }
  }
  return list.done();
}

export type TripleBarrierOptions = {
  // The deviation of one bar's return at each bar, known at its close.
  readonly volatility: Float64Array;
  // Distances of the barriers in deviations of the whole horizon.
  readonly profit: number;
  readonly stop: number;
  readonly horizon: number;
};

export type BarrierLabels = Labels & {
  // 1 for the upper barrier, -1 for the lower, 0 for the end of time.
  readonly touched: Int8Array;
};

// Lopez de Prado (2018, chapter 3) for a long position entered at the next
// open. A bar that reaches both barriers counts as the stop, because a candle
// does not say which came first. A bar that opens beyond a barrier leaves at
// that open and not at the barrier.
export function tripleBarrierLabels(
  candles: CandleSeries,
  options: TripleBarrierOptions,
): BarrierLabels {
  const { volatility, profit, stop, horizon } = options;
  checkCount(horizon, "a horizon");
  if (!(profit > 0 && stop > 0)) {
    throw new GauntletError("invalid-argument", "a barrier is above 0");
  }
  const list = new LabelList();
  const touched: number[] = [];
  const { open, high, low, close } = candles;
  for (let bar = 0; bar + 1 < candles.length; bar += 1) {
    const entry = open[bar + 1] as number;
    const reach = (volatility[bar] as number) * Math.sqrt(horizon);
    if (!(entry > 0 && reach > 0)) continue;
    const upper = entry * Math.exp(profit * reach);
    const lower = entry * Math.exp(-stop * reach);
    let at = bar + 1;
    let exit = Number.NaN;
    let side = 0;
    for (; at <= bar + horizon && at < candles.length; at += 1) {
      const first = open[at] as number;
      // A hole in the path. The barriers may have been met in it.
      if (!(first > 0)) break;
      if ((low[at] as number) <= lower) {
        exit = Math.min(first, lower);
        side = -1;
        break;
      }
      if ((high[at] as number) >= upper) {
        exit = Math.max(first, upper);
        side = 1;
        break;
      }
      if (at === bar + horizon) {
        exit = close[at] as number;
        break;
      }
    }
    if (!Number.isFinite(exit)) continue;
    list.add(bar, at, exit / entry - 1);
    touched.push(side);
  }
  return { ...list.done(), touched: Int8Array.from(touched) };
}

// Overlapping labels share the same moves. A sample that shares each of its
// bars with four others brings about a fifth of an observation, and that is
// its weight (Lopez de Prado, 2018, section 4.3). A label lives from the bar
// after its start to its end.
export function uniquenessWeights(
  labels: Pick<LabelColumns, "start" | "end">,
): Float64Array {
  const { start, end } = labels;
  let last = 0;
  for (let row = 0; row < end.length; row += 1) {
    last = Math.max(last, end[row] as number);
  }
  const alive = new Float64Array(last + 2);
  const add = (at: number, amount: number): void => {
    alive[at] = (alive[at] as number) + amount;
  };
  for (let row = 0; row < start.length; row += 1) {
    if (!((end[row] as number) > (start[row] as number))) {
      throw new GauntletError(
        "invalid-argument",
        `label ${row} has no bar to live in`,
      );
    }
    add((start[row] as number) + 1, 1);
    add((end[row] as number) + 1, -1);
  }
  // Sums of 1 / count up to each bar, so that a mean over a life is one
  // subtraction.
  const sums = new Float64Array(last + 2);
  let count = 0;
  for (let bar = 0; bar <= last; bar += 1) {
    count += alive[bar] as number;
    sums[bar + 1] = (sums[bar] as number) + (count > 0 ? 1 / count : 0);
  }
  return Float64Array.from({ length: start.length }, (_, row) => {
    const from = (start[row] as number) + 1;
    const to = (end[row] as number) + 1;
    return ((sums[to] as number) - (sums[from] as number)) / (to - from);
  });
}
