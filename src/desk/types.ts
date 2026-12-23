import type { Fixed } from "../base/fixed.ts";
import type { CostModel, StrategyParams } from "../research/index.ts";
import type { Venue } from "../venue/index.ts";

// research: nothing runs. shadow: orders are worked out and the gate is asked,
// and nothing is sent. paper: orders go to the paper venue. There is nothing
// above paper.
export type Stage = "research" | "shadow" | "paper";
export const STAGES = ["research", "shadow", "paper"] as const;

// A desk that plays recorded data and one that follows a live market never
// share a stream, because a replay may start at any stage.
export type Mode = "live" | "replay";

// What a strategy may see of the venue. The way to place an order is not
// among it.
export type MarketReader = Pick<
  Venue,
  "name" | "instruments" | "book" | "markPrice" | "account"
>;

// How a strategy that fits was trained in the study.
export type Training = {
  readonly mode: "anchored" | "rolling";
  readonly trainBars: number;
  readonly testBars: number;
  readonly purgeBars: number;
};

// A mean that is watched. A value beyond the clip counts as the clip.
export type Watched = {
  readonly clip: number;
  // How far below what was expected the mean may be, for one bar, as a
  // fraction of equity.
  readonly tolerance: number;
};

export type DeskConfig = {
  // The stream is desk:<name>, and the risk gate is risk:<name>.
  readonly name: string;
  readonly strategy: {
    readonly name: string;
    readonly params: StrategyParams;
    // The bar of the dataset at which the study began to decide, which is what
    // its first training part and the purge take: trainBars + purgeBars. A
    // strategy that acts every few bars counts from there.
    readonly firstBar: number;
    readonly training?: Training;
  };
  // Digest of the files of the dataset that the strategy was studied on.
  readonly dataset: string;
  readonly execution: {
    // Targets whose absolute sum is above this are scaled down together.
    readonly maxGross: number;
    // A position this close to its target, as a fraction of equity, is left
    // alone.
    readonly band: number;
    // Share of the other side of the book, up to the limit price, that one
    // order takes.
    readonly participation: number;
    // How far past the best price an order may trade, as a fraction.
    readonly slippage: number;
    // A decision is made and its orders are sent no later than this after the
    // bar closed.
    readonly maxTargetAgeMs: number;
    // The wait after an order was refused.
    readonly retryMs: number;
  };
  readonly promotion: {
    readonly maxEvidenceAgeMs: number;
    readonly minShadowMs: number;
    readonly minShadowBars: number;
    // Largest mean of |observed - expected| over the bars in shadow.
    readonly maxDivergence: number;
  };
  readonly demotion: {
    // Of both sequences together: 0.99 leaves 1% for a false alarm, ever.
    readonly level: number;
    // Realized return less what the cost model says of the same bar.
    readonly execution: Watched;
    // Realized return less the mean that the evidence has.
    readonly result: Watched;
  };
};

// What the evidence predicts, kept with the stage it led to.
export type Expectation = {
  readonly costs: CostModel;
  // Mean net return of one bar.
  readonly returnPerBar: number;
};

export type Holding = {
  readonly symbol: string;
  readonly size: Fixed;
  readonly mark: Fixed;
};

// An account at one moment. Its equity is cash plus every size at its mark.
export type Book = {
  readonly t: number;
  readonly cash: Fixed;
  readonly holdings: readonly Holding[];
};

export type Quote = {
  readonly t: number;
  readonly mark: Fixed;
  readonly bid?: Fixed;
  readonly ask?: Fixed;
};

export type Source =
  | { readonly kind: "strategy"; readonly bar: number }
  | { readonly kind: "agent"; readonly principal: string };

// How the policy answered for an order of an agent.
export type PolicyAnswer = {
  readonly effect: "allow" | "deny" | "ask";
  readonly rule?: string;
  readonly reason: string;
  readonly digest: string;
};

// One thing that is wrong with a request: which check, and what it saw.
export type Problem = {
  readonly check: string;
  readonly detail: string;
  readonly observed?: string;
  readonly limit?: string;
};
