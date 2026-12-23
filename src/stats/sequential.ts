import { finite, invalid, openUnit, wholeNumber } from "./check.ts";
import type { Estimate } from "./types.ts";

export type SprtDecision = "continue" | "accept-null" | "accept-alternative";

export type SprtPlan = {
  // The pass rate under each hypothesis.
  readonly nullRate: number;
  readonly alternativeRate: number;
  // The chance of accepting the alternative when the null is true.
  readonly alpha: number;
  // The chance of accepting the null when the alternative is true.
  readonly beta: number;
};

// Wald's sequential probability ratio test for pass or fail trials. The
// trials have to be independent with one pass rate, so shuffle the tasks: a
// suite run task by task is neither. With Wald's limits the two error rates
// add up to at most alpha + beta, and each alone is at most alpha / (1 - beta)
// and beta / (1 - alpha). A rate between the two hypotheses can keep it going
// for a long time, so the caller sets a cap, and reaching the cap is no
// decision.
export class Sprt {
  readonly #pass: number;
  readonly #fail: number;
  readonly #upper: number;
  readonly #lower: number;
  #logRatio = 0;
  #trials = 0;
  #decision: SprtDecision = "continue";

  constructor(plan: SprtPlan) {
    const p0 = openUnit(plan.nullRate, "nullRate");
    const p1 = openUnit(plan.alternativeRate, "alternativeRate");
    if (p0 === p1) throw invalid("the two hypotheses are the same rate");
    const alpha = openUnit(plan.alpha, "alpha");
    const beta = openUnit(plan.beta, "beta");
    if (alpha + beta >= 1) throw invalid("alpha and beta add up to 1 or more");
    this.#pass = Math.log(p1 / p0);
    this.#fail = Math.log((1 - p1) / (1 - p0));
    this.#upper = Math.log((1 - beta) / alpha);
    this.#lower = Math.log(beta / (1 - alpha));
  }

  // Once there is a decision it stands. Going on past the limit until the
  // answer changes is the thing this test is there to prevent.
  push(passed: boolean): SprtDecision {
    if (this.#decision !== "continue") return this.#decision;
    this.#trials += 1;
    this.#logRatio += passed ? this.#pass : this.#fail;
    if (this.#logRatio >= this.#upper) this.#decision = "accept-alternative";
    else if (this.#logRatio <= this.#lower) this.#decision = "accept-null";
    return this.#decision;
  }

  get decision(): SprtDecision {
    return this.#decision;
  }

  get trials(): number {
    return this.#trials;
  }

  get logLikelihoodRatio(): number {
    return this.#logRatio;
  }
}

// An interval at every n that holds at all of them at once: with probability
// `level` the true mean is inside every interval the sequence ever shows. So
// it can be looked at after each trial and the run stopped for any reason,
// which an ordinary 95% interval does not survive.
//
// What it needs: values inside known bounds, and each value having the same
// mean given the ones before it. Independence is enough and is more than it
// needs. Trials that go through the tasks in order break it. Shuffle them.
export type ConfidenceSequence = {
  push(value: number): void;
  readonly current: SequenceEstimate;
};

export type SequenceEstimate = Estimate & {
  // No mean is left that fits every value. Either the values do not share one
  // mean or this is the 1 - level of runs that miss. The interval is the last
  // one that was not empty.
  readonly contradicted: boolean;
};

export type SequenceOptions = {
  readonly level?: number;
  // The bounds of a value. A pass or fail is 0 or 1. The difference of two
  // paired trials is from -1 to 1.
  readonly bounds?: { readonly low: number; readonly high: number };
};

// A bet is at most this share of what would bankrupt it.
const LARGEST_BET = 0.5;

// Shared by both sequences: the running mean and variance that set the size
// of the next bet. Each bet uses only what came before it, and that is what
// makes the capital a martingale.
class Bets {
  readonly level: number;
  readonly low: number;
  readonly span: number;
  // log(2 / alpha): each side gets half of the error.
  readonly target: number;
  count = 0;
  #sum = 0;
  #squares = 0.25;

  constructor(options: SequenceOptions) {
    this.level = openUnit(options.level ?? 0.95, "level");
    const { low, high } = options.bounds ?? { low: 0, high: 1 };
    this.low = finite(low, "bounds.low");
    this.span = finite(high, "bounds.high") - low;
    if (!(this.span > 0)) throw invalid("the bounds leave no room for values");
    this.target = Math.log(2 / (1 - this.level));
  }

  toUnit(value: number): number {
    finite(value, "value");
    const unit = (value - this.low) / this.span;
    if (!(unit >= 0 && unit <= 1)) {
      throw invalid(
        `${value} is outside ${this.low} to ${this.low + this.span}`,
      );
    }
    return unit;
  }

  // The predicted mean and the bet for the next value.
  next(): { readonly guess: number; readonly bet: number } {
    const t = this.count + 1;
    const spread = this.#squares / t;
    return {
      guess: (0.5 + this.#sum) / t,
      bet: Math.sqrt((2 * this.target) / (spread * t * Math.log(t + 1))),
    };
  }

  see(unit: number): void {
    this.count += 1;
    this.#sum += unit;
    const guess = (0.5 + this.#sum) / (this.count + 1);
    this.#squares += (unit - guess) ** 2;
  }

  estimate(low: number, high: number, contradicted: boolean): SequenceEstimate {
    const back = (unit: number): number => this.low + unit * this.span;
    return {
      value: this.count === 0 ? Number.NaN : back(this.#sum / this.count),
      low: back(low),
      high: back(high),
      level: this.level,
      n: this.count,
      contradicted,
    };
  }
}

// The empirical Bernstein sequence of Waudby-Smith and Ramdas (2024, theorem
// 2). Constant time and memory for each value.
export class BernsteinSequence implements ConfidenceSequence {
  readonly #bets: Bets;
  #weight = 0;
  #weighted = 0;
  #penalty = 0;
  #low = 0;
  #high = 1;
  #contradicted = false;

  constructor(options: SequenceOptions = {}) {
    this.#bets = new Bets(options);
  }

  push(value: number): void {
    const unit = this.#bets.toUnit(value);
    const { guess, bet } = this.#bets.next();
    const size = Math.min(LARGEST_BET, bet);
    this.#weight += size;
    this.#weighted += size * unit;
    this.#penalty += (unit - guess) ** 2 * (-Math.log1p(-size) - size);
    this.#bets.see(unit);
    const centre = this.#weighted / this.#weight;
    const reach = (this.#bets.target + this.#penalty) / this.#weight;
    const low = Math.max(this.#low, centre - reach);
    const high = Math.min(this.#high, centre + reach);
    if (low > high) {
      this.#contradicted = true;
      return;
    }
    this.#low = low;
    this.#high = high;
  }

  get current(): SequenceEstimate {
    return this.#bets.estimate(this.#low, this.#high, this.#contradicted);
  }
}

const DEFAULT_GRID = 1000;

// The hedged betting sequence of the same paper (theorem 3). For each mean m
// on a grid, two gamblers bet that the true mean is above and below m. If m is
// the true mean neither can expect to gain, so by Ville's inequality the
// chance that one ever multiplies its capital by 2 / alpha is under alpha / 2.
// An m where that happened is out for good. It is shorter than the Bernstein
// sequence for the first few hundred values, by a quarter to a third at 30,
// and the two are about even from 1000 on. It costs time in proportion to the
// grid for each value.
export class BettingSequence implements ConfidenceSequence {
  readonly #bets: Bets;
  readonly #grid: number;
  // Log capital of the gambler who bets the mean is above grid point i, and
  // of the one who bets it is below. The first falls with i and the second
  // rises, so the means ruled out are always the two ends.
  readonly #above: Float64Array;
  readonly #below: Float64Array;
  // The largest grid point ruled out from below and the smallest one ruled
  // out from above. The interval runs from one to the other, so rounding to
  // the grid only ever makes it wider.
  #lowOut = -1;
  #highOut: number;
  #contradicted = false;

  constructor(options: SequenceOptions & { readonly grid?: number } = {}) {
    this.#bets = new Bets(options);
    this.#grid = wholeNumber(options.grid ?? DEFAULT_GRID, "grid", 10);
    this.#above = new Float64Array(this.#grid + 1);
    this.#below = new Float64Array(this.#grid + 1);
    this.#highOut = this.#grid + 1;
  }

  push(value: number): void {
    const unit = this.#bets.toUnit(value);
    const { bet } = this.#bets.next();
    this.#bets.see(unit);
    if (this.#contradicted) return;
    const target = this.#bets.target;
    const first = Math.max(0, this.#lowOut);
    const last = Math.min(this.#grid, this.#highOut);
    for (let index = first; index <= last; index += 1) {
      const mean = index / this.#grid;
      const gap = unit - mean;
      const up = Math.min(bet, LARGEST_BET / mean);
      const down = Math.min(bet, LARGEST_BET / (1 - mean));
      this.#above[index] = at(this.#above, index) + Math.log1p(up * gap);
      this.#below[index] = at(this.#below, index) + Math.log1p(-down * gap);
    }
    while (
      this.#lowOut + 1 < this.#highOut &&
      this.#lowOut < this.#grid &&
      at(this.#above, this.#lowOut + 1) >= target
    ) {
      this.#lowOut += 1;
    }
    while (
      this.#highOut - 1 > this.#lowOut &&
      this.#highOut > 0 &&
      at(this.#below, this.#highOut - 1) >= target
    ) {
      this.#highOut -= 1;
    }
    this.#contradicted =
      (this.#highOut <= this.#grid &&
        at(this.#above, this.#highOut) >= target) ||
      (this.#lowOut >= 0 && at(this.#below, this.#lowOut) >= target);
  }

  get current(): SequenceEstimate {
    return this.#bets.estimate(
      Math.max(0, this.#lowOut) / this.#grid,
      Math.min(this.#grid, this.#highOut) / this.#grid,
      this.#contradicted,
    );
  }
}

function at(values: Float64Array, index: number): number {
  return values[index] as number;
}
