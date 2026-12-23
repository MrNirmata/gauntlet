import { mul, toNumber } from "../base/fixed.ts";
import type { CostModel } from "../research/index.ts";
import { BernsteinSequence } from "../stats/index.ts";
import type { DeskEvent, Interval, StageCause } from "./events.ts";
import type { Book, DeskConfig, Watched } from "./types.ts";

type Outcome = Extract<DeskEvent, { readonly type: "outcome" }>;
type Bar = Extract<DeskEvent, { readonly type: "bar" }>;

export function equityOf(book: Book): number {
  let equity: bigint = book.cash;
  for (const { size, mark } of book.holdings) equity += mul(size, mark);
  return toNumber(equity as Book["cash"]);
}

export type MeasureInput = {
  readonly bar: Bar;
  readonly after: Book;
  // The marks now, also of what was meant to be held and is not.
  readonly marks: ReadonlyMap<string, number>;
  readonly costs: CostModel;
  readonly transfers: number;
  // Sum of the funding rates paid since the decision.
  paid(symbol: string): number;
  // Traded in the market since the decision, in quote currency.
  volume(symbol: string): number;
};

// The return of one bar, and the return the cost model of the evidence gives
// for the same bar: it starts from the book that was really there, gets to the
// goals at once, pays the modelled cost, and then moves with the same marks.
// So a difference is what execution did, and one bad bar does not echo in the
// next.
export function measure(
  input: MeasureInput,
): Pick<Outcome, "realized" | "expected" | "expectedCost"> {
  const { bar, costs, marks } = input;
  const before = equityOf(bar.book);
  if (!(before > 0)) return { realized: 0, expected: 0, expectedCost: 0 };
  const held = new Map(
    bar.book.holdings.map((item) => [item.symbol, toNumber(item.size)]),
  );
  const symbols = new Set([...held.keys(), ...Object.keys(bar.goals)]);
  let moved = 0;
  let cost = 0;
  for (const symbol of symbols) {
    const quote = bar.quotes[symbol];
    const has = held.get(symbol) ?? 0;
    const size =
      bar.goals[symbol] === undefined ? has : toNumber(bar.goals[symbol]);
    const holding = bar.book.holdings.find((item) => item.symbol === symbol);
    const start = quote?.mark ?? holding?.mark;
    if (start === undefined) continue;
    const from = toNumber(start);
    moved += size * ((marks.get(symbol) ?? from) - from);
    const traded = Math.abs(size - has) * from;
    const volume = input.volume(symbol);
    const share = volume > 0 ? Math.min(1, traded / volume) : 1;
    cost +=
      traded *
      (costs.takerFee + costs.halfSpread + costs.impact * Math.sqrt(share));
    if (costs.funding) cost += size * from * input.paid(symbol);
  }
  return {
    realized: (equityOf(input.after) - before - input.transfers) / before,
    expected: (moved - cost) / before,
    expectedCost: cost / before,
  };
}

export type Verdict = {
  readonly cause: Extract<StageCause, "execution" | "result">;
  readonly statistic: Interval;
  readonly reason: string;
};

class Watch {
  readonly #cause: Verdict["cause"];
  readonly #limits: Watched;
  readonly #sequence: BernsteinSequence;

  constructor(cause: Verdict["cause"], limits: Watched, level: number) {
    this.#cause = cause;
    this.#limits = limits;
    const { clip } = limits;
    this.#sequence = new BernsteinSequence({
      level,
      bounds: { low: -clip, high: clip },
    });
  }

  push(value: number): void {
    const { clip } = this.#limits;
    this.#sequence.push(Math.min(clip, Math.max(-clip, value)));
  }

  get interval(): Interval | undefined {
    const { value, low, high, n } = this.#sequence.current;
    return n === 0 ? undefined : { value, low, high, n };
  }

  verdict(): Verdict | undefined {
    const statistic = this.interval;
    if (statistic === undefined) return undefined;
    const what =
      this.#cause === "execution"
        ? "realized less expected return"
        : "realized return less that of the evidence";
    const { contradicted } = this.#sequence.current;
    if (!contradicted && statistic.high >= -this.#limits.tolerance) {
      return undefined;
    }
    return {
      cause: this.#cause,
      statistic,
      reason: contradicted
        ? `${what}: no single mean fits the ${statistic.n} bars`
        : `${what}: the mean of ${statistic.n} bars is below ${-this.#limits.tolerance}`,
    };
  }
}

// Two means, each inside a confidence sequence. A sequence holds at every bar
// at once, so looking after each of them and stopping at the first alarm does
// not raise the chance of a false one. The two share what the level leaves.
export class Drift {
  readonly #execution: Watch;
  readonly #result: Watch;
  readonly #returnPerBar: number;
  #bars = 0;
  #distance = 0;

  constructor(limits: DeskConfig["demotion"], returnPerBar: number) {
    const level = 1 - (1 - limits.level) / 2;
    this.#execution = new Watch("execution", limits.execution, level);
    this.#result = new Watch("result", limits.result, level);
    this.#returnPerBar = returnPerBar;
  }

  push(outcome: Pick<Outcome, "realized" | "expected" | "counted">): void {
    if (!outcome.counted) return;
    this.#bars += 1;
    this.#distance += Math.abs(outcome.realized - outcome.expected);
    this.#execution.push(outcome.realized - outcome.expected);
    this.#result.push(outcome.realized - this.#returnPerBar);
  }

  get bars(): number {
    return this.#bars;
  }

  // Mean of |realized - expected|. Undefined before the first bar.
  get divergence(): number | undefined {
    return this.#bars === 0 ? undefined : this.#distance / this.#bars;
  }

  get execution(): Interval | undefined {
    return this.#execution.interval;
  }

  get result(): Interval | undefined {
    return this.#result.interval;
  }

  verdict(): Verdict | undefined {
    return this.#execution.verdict() ?? this.#result.verdict();
  }
}
