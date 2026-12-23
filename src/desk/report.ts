import { GauntletError } from "../base/errors.ts";
import { type Fixed, toNumber } from "../base/fixed.ts";
import type { Journal } from "../journal/index.ts";
import { decodeEvent } from "../risk/events.ts";
import { type Difference, riskStream } from "../risk/index.ts";
import { type Attribution, Ledger } from "./attribution.ts";
import { type DeskEvent, decodeDeskEvent, deskStream } from "./events.ts";
import { type Problem, STAGES, type Stage } from "./types.ts";

export type Outcomes = {
  // Bars with an outcome, and those of them that covered one bar.
  readonly bars: number;
  readonly counted: number;
  // Compounded over the bars.
  readonly realized: number;
  readonly expected: number;
  readonly expectedCost: number;
  // Mean of |realized - expected| of a counted bar.
  readonly divergence: number;
};

export type DeskReport = {
  readonly name: string;
  // Absent for a desk of agents, which has none.
  readonly stage?: Stage;
  readonly stages: readonly Extract<DeskEvent, { type: "stage" }>[];
  // Of the account at the paper venue.
  readonly account?: Attribution & {
    // Fractions of the equity at the start. Net is the change without
    // transfers, and gross is the price part alone.
    readonly net: number;
    readonly gross: number;
  };
  readonly orders: {
    readonly written: number;
    readonly approved: number;
    readonly refused: number;
    // One refusal counts for every check it failed.
    readonly refusedBy: Readonly<Record<string, number>>;
  };
  readonly outcomes: Readonly<Partial<Record<Stage, Outcomes>>>;
  readonly skippedBars: number;
  readonly missedBars: number;
  // Where the account of the venue is not what the fills add up to, by the
  // last look of the gate. Money that is there and that nothing explains is
  // here, because the gate leaves it out of the equity.
  readonly differences: readonly Difference[];
};

// What the journal says about a desk. Nothing is asked of a venue, so a report
// can be made of a desk that is gone.
export async function reportOf(
  journal: Journal,
  name: string,
  options: { readonly from?: number } = {},
): Promise<DeskReport> {
  const from = options.from ?? Number.NEGATIVE_INFINITY;
  const stream = deskStream(name);
  if (journal.version(stream) === 0) {
    throw new GauntletError("not-found", `the journal has no ${stream}`);
  }
  const sums = new Map<Stage, Sum>();
  const stages: Extract<DeskEvent, { type: "stage" }>[] = [];
  const refusedBy = new Map<string, number>();
  let stage: Stage = "research";
  let hasStage = false;
  let written = 0;
  let approved = 0;
  let refused = 0;
  let skippedBars = 0;
  let missedBars = 0;
  const refuse = (problems: readonly Problem[]): void => {
    refused += 1;
    for (const { check } of problems) {
      refusedBy.set(check, (refusedBy.get(check) ?? 0) + 1);
    }
  };
  for await (const record of journal.read({ stream })) {
    const event = decodeDeskEvent(record);
    if (event.type === "opened") hasStage = true;
    if (event.type === "stage") {
      hasStage = true;
      stages.push(event);
      stage = event.to;
    }
    if (event.t < from) continue;
    if (event.type === "order") written += 1;
    if (event.type === "refused") refuse(event.problems);
    if (event.type === "answer") {
      if (event.problems.length > 0) refuse(event.problems);
      // The second answer of an order that had none is not a second approval.
      else if (event.approved && event.decision !== undefined) approved += 1;
    }
    if (event.type === "bar") {
      if (event.action === "skipped") skippedBars += 1;
      missedBars += event.missed;
    }
    if (event.type === "outcome") {
      const sum = sums.get(stage) ?? new Sum();
      sum.add(event);
      sums.set(stage, sum);
    }
  }
  const ledger = new Ledger(options);
  let differences: readonly Difference[] = [];
  for await (const record of journal.read({ stream: riskStream(name) })) {
    const event = decodeEvent(record);
    ledger.apply(event);
    if (event.type === "reconciliation") differences = event.differences;
  }
  const { result } = ledger;
  return {
    name,
    ...(hasStage ? { stage } : {}),
    stages,
    ...(result === undefined ? {} : { account: accountOf(result) }),
    orders: {
      written,
      approved,
      refused,
      refusedBy: Object.fromEntries([...refusedBy].sort()),
    },
    outcomes: Object.fromEntries(
      STAGES.flatMap((item) => {
        const sum = sums.get(item);
        return sum === undefined ? [] : [[item, sum.outcomes]];
      }),
    ),
    skippedBars,
    missedBars,
    differences,
  };
}

class Sum {
  #bars = 0;
  #counted = 0;
  #realized = 1;
  #expected = 1;
  #cost = 0;
  #distance = 0;

  add(event: Extract<DeskEvent, { type: "outcome" }>): void {
    this.#bars += 1;
    this.#realized *= 1 + event.realized;
    this.#expected *= 1 + event.expected;
    this.#cost += event.expectedCost;
    if (!event.counted) return;
    this.#counted += 1;
    this.#distance += Math.abs(event.realized - event.expected);
  }

  get outcomes(): Outcomes {
    return {
      bars: this.#bars,
      counted: this.#counted,
      realized: this.#realized - 1,
      expected: this.#expected - 1,
      expectedCost: this.#cost,
      divergence: this.#counted === 0 ? 0 : this.#distance / this.#counted,
    };
  }
}

function accountOf(result: Attribution): NonNullable<DeskReport["account"]> {
  const { from, change, transfers, adopted, parts } = result;
  const start = toNumber(from.equity);
  const share = (amount: Fixed): number =>
    start > 0 ? toNumber(amount) / start : 0;
  return {
    ...result,
    net: share((change - transfers - adopted) as Fixed),
    gross: share(parts.price),
  };
}
