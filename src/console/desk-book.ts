import { messageOf } from "../base/errors.ts";
import { type DeskEvent, decodeDeskEvent } from "../desk/index.ts";
import type { JournalRecord } from "../journal/index.ts";
import type { ChainLink, Place, StageInfo } from "./types.ts";

const MAX_STAGES = 200;
// Orders and bars whose place is kept. An older order still has the part of
// its chain that the risk gate wrote.
const MAX_PLACES = 50_000;

// Requests that became no order. The page shows the last of them, and the
// journal has them all.
const MAX_TURNED_AWAY = 20;

type StageStep = StageInfo & Pick<Place, "seq">;

// The desk stream of a name: how it got to its stage, and where its bars and
// orders are.
export class DeskBook {
  readonly name: string;
  mode: string | undefined;
  updatedAt = 0;
  problem: string | undefined;
  stages: StageStep[] = [];
  // From the id of an order to its record and to the bar it came from.
  readonly orders = new Map<string, { seq: number; bar: number | undefined }>();
  // Seqs, the newest last.
  readonly turnedAway: number[] = [];
  #bar: number | undefined;

  constructor(name: string) {
    this.name = name;
  }

  get stage(): StageInfo | undefined {
    const last = this.stages.at(-1);
    if (!last) return undefined;
    const { seq: _, ...stage } = last;
    return this.mode === undefined ? stage : { ...stage, mode: this.mode };
  }

  apply(record: JournalRecord): void {
    if (this.problem !== undefined) return;
    try {
      this.#take(record.seq, decodeDeskEvent(record));
      this.updatedAt = record.ts;
    } catch (error) {
      this.problem = messageOf(error);
    }
  }

  #take(seq: number, event: DeskEvent): void {
    switch (event.type) {
      case "opened":
        this.mode = event.mode;
        return;
      case "stage":
        this.stages.push({
          seq,
          stage: event.to,
          since: event.t,
          by: event.by,
          cause: event.cause,
          reason: event.reason,
          ...(event.evidence ? { evidence: event.evidence.id } : {}),
        });
        if (this.stages.length > MAX_STAGES) this.stages.shift();
        return;
      case "bar":
        this.#bar = seq;
        return;
      case "order": {
        const bar = event.source.kind === "strategy" ? this.#bar : undefined;
        this.orders.set(event.order.clientId, { seq, bar });
        if (this.orders.size > MAX_PLACES) {
          const [oldest] = this.orders.keys();
          if (oldest !== undefined) this.orders.delete(oldest);
        }
        return;
      }
      case "refused":
        this.turnedAway.push(seq);
        if (this.turnedAway.length > MAX_TURNED_AWAY) this.turnedAway.shift();
        return;
      default:
    }
  }
}

const percent = (share: number): string => `${(share * 100).toFixed(2)}%`;

const time = (t: number): string => new Date(t).toISOString();

// The link that a desk record is in the chain of one order. Undefined when it
// is about something else.
export function deskLink(
  record: JournalRecord,
  clientId: string,
  symbol: string,
): ChainLink | undefined {
  const event = decodeDeskEvent(record);
  const link = (what: string, line: string): ChainLink => ({
    seq: record.seq,
    ts: record.ts,
    what,
    line,
  });
  switch (event.type) {
    case "bar": {
      const target = event.targets[symbol];
      const close = event.closes[symbol];
      return link(
        "bar",
        `the bar that closed at ${time(event.bar)}${close === undefined ? "" : ` at ${close}`} gave ${target === undefined ? "no target" : `a target of ${percent(target)} of equity`}, ${event.action}`,
      );
    }
    case "order": {
      if (event.order.clientId !== clientId) return undefined;
      const { source, policy } = event;
      const from =
        source.kind === "strategy"
          ? `the strategy, bar ${time(source.bar)}`
          : `the agent of ${source.principal}`;
      return link(
        "order",
        `from ${from}${policy ? `. Policy: ${policy.effect} by ${policy.rule ?? "default"}, ${policy.reason}` : ""}`,
      );
    }
    case "answer": {
      if (event.clientId !== clientId) return undefined;
      const wrong = event.problems.map((item) => item.check).join(", ");
      return link(
        "answer",
        `${event.approved ? "approved" : "refused"}${wrong ? `: ${wrong}` : ""}${event.status ? `, ${event.status}` : ""}${event.shadow ? ", in shadow, nothing was sent" : ""}${event.note ? `, ${event.note}` : ""}`,
      );
    }
    case "cancel":
      return event.clientId === clientId
        ? link("cancel", `the agent of ${event.principal} takes it back`)
        : undefined;
    default:
      return undefined;
  }
}
