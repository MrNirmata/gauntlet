import { Prng } from "../base/prng.ts";
import { BettingSequence, type SequenceEstimate } from "../stats/index.ts";
import type { StopRule } from "./report.ts";
import type { TrialResult } from "./types.ts";

export type Slot = { readonly task: string; readonly trial: number };

export function slotKey(task: string, trial: number): string {
  return `${task}/${trial}`;
}

// The world of a trial. It depends on the seed of the eval, the task, and the
// number of the trial, and not on the subject. Two subjects evaluated with one
// seed meet the same worlds, which is what makes their results pairs.
export function trialSeed(seed: number, task: string, trial: number): number {
  return new Prng(`${seed}/${task}/${trial}`).uint32();
}

// Every task once, in a drawn order, then every task again. An eval that stops
// half way has then seen all tasks about equally often.
//
// With a stop rule each place is a task drawn from all tasks, whatever came
// before. Each trial then passes with the same chance, the mean over the
// tasks, and a confidence sequence needs just that. Rounds would not do: the
// last trial of a round is the task that is left over.
export function schedule(
  tasks: readonly string[],
  trials: number,
  seed: number,
  rule: StopRule | undefined,
): readonly Slot[] {
  const prng = new Prng(seed).fork("schedule");
  const next = new Map<string, number>();
  const take = (task: string): Slot => {
    const trial = (next.get(task) ?? 0) + 1;
    next.set(task, trial);
    return { task, trial };
  };
  if (rule) {
    return Array.from({ length: tasks.length * trials }, () =>
      take(prng.pick(tasks)),
    );
  }
  return Array.from({ length: trials }, () =>
    prng.shuffle([...tasks]).map(take),
  ).flat();
}

export type Sequential = {
  readonly estimate: SequenceEstimate;
  readonly decision: "above" | "below" | "open";
};

const passOf = (result: TrialResult): number =>
  result.status === "pass" ? 1 : 0;

// Reads the results in the order of the schedule and not in the order they
// came in. Failures often take longer than passes, so the first results to
// arrive are not a fair sample. It stops at the first gap, and goes on from
// there when it is asked again.
export class Follower {
  readonly #slots: readonly Slot[];
  readonly #rule: StopRule;
  readonly #scoreOf: (result: TrialResult) => number;
  readonly #sequence: BettingSequence;
  #next = 0;
  #decision: Sequential["decision"] = "open";

  constructor(
    slots: readonly Slot[],
    rule: StopRule,
    scoreOf: (result: TrialResult) => number = passOf,
  ) {
    this.#slots = slots;
    this.#rule = rule;
    this.#scoreOf = scoreOf;
    this.#sequence = new BettingSequence({ level: rule.level });
  }

  follow(results: ReadonlyMap<string, TrialResult>): Sequential {
    // What was started before a decision was known is not read. The interval
    // would hold with it as well, and a decision stands.
    while (this.#decision === "open" && this.#next < this.#slots.length) {
      const { task, trial } = this.#slots[this.#next] as Slot;
      const result = results.get(slotKey(task, trial));
      if (!result || result.status === "error") break;
      this.#next += 1;
      this.#sequence.push(this.#scoreOf(result));
      const { low, high, contradicted } = this.#sequence.current;
      if (contradicted) break;
      if (low >= this.#rule.rate) this.#decision = "above";
      else if (high < this.#rule.rate) this.#decision = "below";
    }
    return { estimate: this.#sequence.current, decision: this.#decision };
  }
}
