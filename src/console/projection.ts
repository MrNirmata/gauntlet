import { messageOf } from "../base/errors.ts";
import { toNumber } from "../base/fixed.ts";
import { isRecord } from "../base/json.ts";
import { type JournalRecord, STREAMS } from "../journal/index.ts";
import { drawdown, type EquityCurve } from "../risk/equity.ts";
import { decodeEvent } from "../risk/events.ts";
import { RiskState } from "../risk/state.ts";
import { DeskBook } from "./desk-book.ts";
import type { EquityPoint } from "./types.ts";

// What the console remembers of a journal: where things are, and not what they
// say. A page of rows is then a few reads by seq, however long the journal is.
// It is made in one pass and goes on from there with every new record.

const FIRST_ROOM = 256;

// The seqs of one kind of record, in order.
export class Column {
  #seqs = new Float64Array(FIRST_ROOM);
  #times = new Float64Array(FIRST_ROOM);
  length = 0;

  push(seq: number, ts: number): void {
    if (this.length === this.#seqs.length) {
      this.#seqs = grown(this.#seqs);
      this.#times = grown(this.#times);
    }
    this.#seqs[this.length] = seq;
    this.#times[this.length] = ts;
    this.length += 1;
  }

  seq(index: number): number {
    return this.#seqs[index] as number;
  }

  ts(index: number): number {
    return this.#times[index] as number;
  }
}

function grown(old: Float64Array<ArrayBuffer>): Float64Array<ArrayBuffer> {
  const larger = new Float64Array(old.length * 2);
  larger.set(old);
  return larger;
}

const MAX_POINTS = 4096;

// The equity over the whole life of a desk, in a bounded number of points.
// When there is no more room, every four neighbours become the lowest and the
// highest of them, so no fall is ever smoothed away.
class EquitySeries {
  #points: EquityPoint[] = [];
  merged = false;

  push(curve: EquityCurve): void {
    if (this.#points.length >= MAX_POINTS) this.#merge();
    this.#points.push({
      t: curve.t,
      equity: toNumber(curve.equity),
      drawdown: toNumber(drawdown(curve.peak, curve.equity)),
    });
  }

  get points(): readonly EquityPoint[] {
    return this.#points;
  }

  #merge(): void {
    const kept: EquityPoint[] = [];
    for (let at = 0; at < this.#points.length; at += 4) {
      const group = this.#points.slice(at, at + 4);
      let low = 0;
      let high = 0;
      for (const [index, { equity }] of group.entries()) {
        if (equity < (group[low]?.equity ?? 0)) low = index;
        if (equity > (group[high]?.equity ?? 0)) high = index;
      }
      for (const index of new Set([Math.min(low, high), Math.max(low, high)])) {
        kept.push(group[index] as EquityPoint);
      }
    }
    this.#points = kept;
    this.merged = true;
  }
}

export type RunNote = {
  readonly id: string;
  readonly seq: number;
  readonly startedAt: number;
  updatedAt: number;
  records: number;
  ended: string | undefined;
  // What a person was asked and nobody answered, by the records alone. Whether
  // it still waits is for the fold to say.
  asked: Set<string> | undefined;
};

type GuardAsk = {
  readonly id: string;
  readonly seq: number;
  readonly expiresAt: number;
};

export type RiskBook = {
  readonly name: string;
  readonly state: RiskState;
  readonly decisions: Column;
  readonly refused: Column;
  readonly equity: EquitySeries;
  updatedAt: number;
  // Why nothing after it was taken in.
  problem: string | undefined;
};

export type EvalNote = {
  readonly id: string;
  readonly seq: number;
  readonly startedAt: number;
  records: number;
};

// Calls whose outcome was not seen yet. One that never comes back is dropped
// when there are this many younger ones.
const MAX_OPEN_CALLS = 10_000;
// Of one gateway. It has 256 at the most.
const MAX_GUARD_ASKS = 1024;
export class Projection {
  // The next seq to take in.
  next = 1;
  streams = 0;
  readonly runs = new Map<string, RunNote>();
  // The same, in the order they began.
  readonly runOrder: RunNote[] = [];
  readonly asking = new Set<RunNote>();
  readonly guardCalls = new Column();
  readonly guardStopped = new Column();
  // By the seq of a call.
  readonly #outcomes = new Map<number, number>();
  readonly #openCalls = new Map<string, number>();
  readonly guardAsks = new Map<string, GuardAsk>();
  // The call that an approval holds, which knows the effect and the rule. The
  // gateway writes it when it has stopped waiting, so there is none at first.
  readonly heldCalls = new Map<string, number>();
  readonly evals = new Map<string, EvalNote>();
  readonly evalOrder: EvalNote[] = [];
  // What a study tried, and the holdouts that were opened.
  readonly trials = new Column();
  readonly holdouts = new Column();
  readonly risks = new Map<string, RiskBook>();
  readonly desks = new Map<string, DeskBook>();

  outcomeOf(call: number): number | undefined {
    return this.#outcomes.get(call);
  }

  apply(record: JournalRecord): void {
    const { stream } = record;
    this.next = record.seq + 1;
    if (record.version === 1) this.streams += 1;
    const colon = stream.indexOf(":") + 1;
    const id = stream.slice(colon);
    switch (stream.slice(0, colon)) {
      case STREAMS.run:
        this.#run(id, record);
        return;
      case STREAMS.guard:
        this.#guard(id, record);
        return;
      case STREAMS.approval:
        this.#approval(id, record);
        return;
      case STREAMS.eval:
        this.#eval(id, record);
        return;
      case STREAMS.evidence:
        if (id === "trials") this.trials.push(record.seq, record.ts);
        if (id === "holdouts") this.holdouts.push(record.seq, record.ts);
        return;
      case STREAMS.risk:
        this.#risk(id, record);
        return;
      case STREAMS.desk: {
        let book = this.desks.get(id);
        if (!book) {
          book = new DeskBook(id);
          this.desks.set(id, book);
        }
        book.apply(record);
        return;
      }
      default:
    }
  }

  #run(id: string, { seq, ts, type, data }: JournalRecord): void {
    let run = this.runs.get(id);
    if (!run) {
      run = {
        id,
        seq,
        startedAt: ts,
        updatedAt: ts,
        records: 0,
        ended: undefined,
        asked: undefined,
      };
      this.runs.set(id, run);
      this.runOrder.push(run);
    }
    run.updatedAt = ts;
    run.records += 1;
    switch (type) {
      case "approval.requested":
        this.#ask(run, textOf(data, "approval"));
        return;
      case "call.in-doubt":
        if (textOf(data, "handling") === "halt") {
          this.#ask(run, textOf(data, "call"));
        }
        return;
      case "approval.resolved":
      case "approval.expired":
        this.#answer(run, textOf(data, "approval"));
        return;
      case "doubt.resolved":
        this.#answer(run, textOf(data, "call"));
        return;
      case "run.cancel-requested":
        this.asking.delete(run);
        run.asked = undefined;
        return;
      case "run.ended":
        run.ended = textOf(data, "status");
        this.asking.delete(run);
        run.asked = undefined;
        return;
      default:
    }
  }

  #ask(run: RunNote, what: string): void {
    run.asked ??= new Set();
    run.asked.add(what);
    this.asking.add(run);
  }

  #answer(run: RunNote, what: string): void {
    run.asked?.delete(what);
    if (run.asked?.size === 0) {
      run.asked = undefined;
      this.asking.delete(run);
    }
  }

  #guard(session: string, { seq, ts, type, data }: JournalRecord): void {
    const key = `${session} ${textOf(data, "call")}`;
    if (type === "call") {
      this.guardCalls.push(seq, ts);
      const action = textOf(data, "action");
      if (action === "held") {
        const approval = textOf(data, "approval");
        if (approval !== "") this.heldCalls.set(approval, seq);
        dropOldest(this.heldCalls, MAX_GUARD_ASKS);
      }
      if (action !== "forwarded") {
        this.guardStopped.push(seq, ts);
        return;
      }
      this.#openCalls.set(key, seq);
      dropOldest(this.#openCalls, MAX_OPEN_CALLS);
      return;
    }
    if (type !== "outcome") return;
    const call = this.#openCalls.get(key);
    if (call === undefined) return;
    this.#openCalls.delete(key);
    this.#outcomes.set(call, seq);
  }

  #approval(id: string, { seq, type, data }: JournalRecord): void {
    if (type !== "requested") {
      this.guardAsks.delete(id);
      return;
    }
    const expiresAt = isRecord(data) ? Number(data.expiresAt) : 0;
    this.guardAsks.set(id, { id, seq, expiresAt });
    dropOldest(this.guardAsks, MAX_GUARD_ASKS);
  }

  #eval(id: string, { seq, ts }: JournalRecord): void {
    let note = this.evals.get(id);
    if (!note) {
      note = { id, seq, startedAt: ts, records: 0 };
      this.evals.set(id, note);
      this.evalOrder.push(note);
    }
    note.records += 1;
  }

  // The state goes through the same apply as in the gate, so it says what the
  // gate would say after a restart.
  #risk(name: string, record: JournalRecord): void {
    let book = this.risks.get(name);
    if (!book) {
      book = {
        name,
        state: new RiskState(),
        decisions: new Column(),
        refused: new Column(),
        equity: new EquitySeries(),
        updatedAt: record.ts,
        problem: undefined,
      };
      this.risks.set(name, book);
    }
    if (book.problem !== undefined) return;
    try {
      const event = decodeEvent(record);
      book.state.apply(event);
      if (event.type === "decision") {
        book.decisions.push(record.seq, record.ts);
        if (!event.approved) book.refused.push(record.seq, record.ts);
      }
      if (event.type === "equity") book.equity.push(event.curve);
      book.updatedAt = record.ts;
    } catch (error) {
      book.problem = `record ${record.seq}: ${messageOf(error)}`;
    }
  }
}

function textOf(data: unknown, name: string): string {
  const value = isRecord(data) ? data[name] : undefined;
  return typeof value === "string" ? value : "";
}

function dropOldest<K, V>(map: Map<K, V>, most: number): void {
  if (map.size <= most) return;
  for (const key of map.keys()) {
    map.delete(key);
    return;
  }
}
