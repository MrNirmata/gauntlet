import type { Fixed } from "../base/fixed.ts";
import type { Journal, JournalRecord } from "../journal/index.ts";
import { decodeEvent } from "../risk/events.ts";
import type { RiskDecision, RiskEvent, RiskFinding } from "../risk/index.ts";
import type { DeskEvent } from "./events.ts";
import type { Problem } from "./types.ts";

type Answer = Extract<DeskEvent, { readonly type: "answer" }>;

export type GateDecision = {
  readonly type: "decision";
  readonly clientId: string;
  readonly id: string;
  readonly approved: boolean;
  readonly dryRun: boolean;
  readonly problems: readonly Problem[];
};

// The part of the gate's stream that a caller needs to follow its orders.
export type GateRecord =
  | GateDecision
  | {
      readonly type: "ended";
      readonly clientId: string;
      readonly ending: string;
      readonly filled: Fixed;
    }
  | { readonly type: "transfer"; readonly t: number; readonly amount: Fixed };

export function problemsOf(
  findings: readonly RiskFinding[],
): readonly Problem[] {
  return findings
    .filter((finding) => !finding.ok)
    .map(({ ok: _, ...problem }) => problem);
}

export function answerOf(
  clientId: string,
  decision: RiskDecision,
  t: number,
): Answer {
  return {
    type: "answer",
    t,
    clientId,
    decision: decision.id,
    approved: decision.approved,
    problems: problemsOf(decision.findings),
  };
}

export function gateRecordOf(record: JournalRecord): GateRecord | undefined {
  switch (record.type) {
    case "decision":
    case "order-ended":
    case "transfer":
      return digested(decodeEvent(record));
    default:
      return undefined;
  }
}

function digested(event: RiskEvent): GateRecord | undefined {
  switch (event.type) {
    case "decision": {
      const { id, approved, dryRun, order, findings } = event;
      return {
        type: "decision",
        clientId: order.clientId,
        id,
        approved,
        dryRun,
        problems: problemsOf(findings),
      };
    }
    case "order-ended": {
      const { clientId, ending, filled } = event;
      return { type: "ended", clientId, ending, filled };
    }
    case "transfer":
      return { type: "transfer", t: event.t, amount: event.amount };
    default:
      return undefined;
  }
}

async function* readGateRecords(
  journal: Journal,
  stream: string,
): AsyncGenerator<GateRecord> {
  const types = ["decision", "order-ended", "transfer"];
  for await (const record of journal.read({ stream, types })) {
    const item = gateRecordOf(record);
    if (item) yield item;
  }
}

// What each order that ended had filled by then.
export async function readFilled(
  journal: Journal,
  stream: string,
): Promise<ReadonlyMap<string, Fixed>> {
  const filled = new Map<string, Fixed>();
  const types = ["order-ended"];
  for await (const record of journal.read({ stream, types })) {
    const item = gateRecordOf(record);
    if (item?.type === "ended") filled.set(item.clientId, item.filled);
  }
  return filled;
}

export type Lost = {
  // For the orders that had none.
  readonly answers: readonly Answer[];
  // Of orders that were approved and not known to have ended.
  readonly endings: ReadonlyMap<string, string>;
  readonly transfers: readonly { readonly t: number; readonly amount: Fixed }[];
};

// The note of an answer for an order that the gate never saw.
export const NEVER_SEEN = "the process stopped before the gate saw it";

// Puts together from the stream of the gate what a process that stopped did
// not write down about its orders. The orders are given with whether they
// have an answer. A dry run answers an order in shadow. For an agent it is
// somebody who asked how the order would do, and says nothing about the order.
export async function readLost(
  journal: Journal,
  stream: string,
  orders: ReadonlyMap<string, boolean>,
  t: number,
  dryRuns: "answer" | "ignore",
): Promise<Lost> {
  const decisions = new Map<string, GateDecision>();
  const endings = new Map<string, string>();
  const transfers: { t: number; amount: Fixed }[] = [];
  for await (const item of readGateRecords(journal, stream)) {
    if (item.type === "transfer") {
      transfers.push(item);
    } else if (orders.has(item.clientId)) {
      if (item.type === "ended") endings.set(item.clientId, item.ending);
      else if (
        !item.dryRun ||
        (dryRuns === "answer" && !decisions.has(item.clientId))
      ) {
        decisions.set(item.clientId, item);
      }
    }
  }
  const answers: Answer[] = [];
  for (const [clientId, answered] of orders) {
    if (answered) continue;
    const seen = decisions.get(clientId);
    const status = endings.get(clientId);
    endings.delete(clientId);
    answers.push({
      type: "answer",
      t,
      clientId,
      // A dry run is what a desk in shadow asks for. It placed nothing.
      approved: seen?.approved === true && !seen.dryRun,
      problems: seen?.problems ?? [],
      ...(seen === undefined ? {} : { decision: seen.id }),
      ...(status === undefined ? {} : { status }),
      note:
        seen === undefined
          ? NEVER_SEEN
          : "the process stopped before the answer was written",
    });
  }
  return { answers, endings, transfers };
}
