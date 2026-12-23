import { KeyedMutex } from "../base/async.ts";
import type { Clock } from "../base/clock.ts";
import { GauntletError, isGauntletError } from "../base/errors.ts";
import { type Journal, type JournalRecord, STREAMS } from "../journal/types.ts";
import { type RunEvent, runEvents } from "./events.ts";
import { reduce } from "./reduce.ts";
import type { Lease, RunState } from "./state.ts";

// Appends that lost the race for the next version and were made again. Past
// this many something writes to the stream without end.
const MAX_CONFLICTS = 100;

export function runStream(runId: string): string {
  return `${STREAMS.run}${runId}`;
}

// A lease ended by another worker, and not an error of this one.
export function isLeaseLost(error: unknown): boolean {
  return isGauntletError(error, "conflict") && error.details.leaseLost === true;
}

function leaseLost(runId: string, epoch: number): GauntletError {
  return new GauntletError(
    "conflict",
    `lease ${epoch} on run ${runId} is not held any more`,
    { details: { leaseLost: true } },
  );
}

export type LeaseTerms = {
  readonly worker: string;
  readonly leaseMs: number;
  // Leases written at or before this seq belong to processes that are gone.
  readonly abandonedSeq: number;
};

// One run's stream and the state it folds to. Every append names the version
// it follows, so of two writers that saw the same state one writes and the
// other one looks again. That is also the fence: taking a lease is a record,
// and after it no append of the last holder names the right version.
export class RunLog {
  readonly runId: string;
  readonly #stream: string;
  readonly #journal: Journal;
  readonly #clock: Clock;
  readonly #order = new KeyedMutex();
  #state: RunState | undefined;
  #seq = 0;
  // Set while this worker holds the run.
  #held: { readonly epoch: number; readonly leaseMs: number } | undefined;

  constructor(journal: Journal, clock: Clock, runId: string) {
    this.runId = runId;
    this.#stream = runStream(runId);
    this.#journal = journal;
    this.#clock = clock;
  }

  static async open(
    journal: Journal,
    clock: Clock,
    runId: string,
  ): Promise<RunLog> {
    const log = new RunLog(journal, clock, runId);
    if (journal.version(log.#stream) === 0) {
      throw new GauntletError("not-found", `there is no run ${runId}`);
    }
    await log.#refresh();
    return log;
  }

  get state(): RunState {
    if (!this.#state) {
      throw new GauntletError("not-found", `there is no run ${this.runId}`);
    }
    return this.#state;
  }

  // False when the run is there already.
  async create(event: RunEvent): Promise<boolean> {
    try {
      const { type, data } = runEvents.encode(event);
      const records = await this.#journal.append(
        [{ stream: this.#stream, type, data }],
        { expectedVersion: 0 },
      );
      this.#fold(records);
      return true;
    } catch (error) {
      if (!isGauntletError(error, "conflict")) throw error;
      await this.#refresh();
      return false;
    }
  }

  // Appends what `build` makes of the state, all of it or nothing. When
  // someone else wrote first, `build` is asked again with the new state.
  update(build: (state: RunState) => readonly RunEvent[]): Promise<RunState> {
    return this.#order.run("", async () => {
      for (let attempt = 0; attempt < MAX_CONFLICTS; attempt += 1) {
        const before = this.state;
        const events = build(before);
        if (events.length === 0) return before;
        this.#check(before, events);
        try {
          const records = await this.#journal.append(
            events.map((event) => ({
              stream: this.#stream,
              ...runEvents.encode(event),
            })),
            { expectedVersion: before.version },
          );
          this.#fold(records);
          return this.state;
        } catch (error) {
          if (!isGauntletError(error, "conflict")) throw error;
          await this.#refresh();
        }
      }
      throw new GauntletError(
        "conflict",
        `run ${this.runId} is written to all the time`,
      );
    });
  }

  // The same for the worker that holds the lease. The lease is made longer on
  // the way when half of it is gone.
  own(
    build: (state: RunState, epoch: number) => readonly RunEvent[],
  ): Promise<RunState> {
    return this.update((state) => {
      const { epoch } = this.#requireLease(state);
      const events = build(state, epoch);
      const last = events.at(-1)?.type;
      if (
        events.length === 0 ||
        last === "run.ended" ||
        last === "run.paused"
      ) {
        return events;
      }
      const renewal = this.#renewal(state, 0.5);
      return renewal ? [renewal, ...events] : events;
    });
  }

  async renew(): Promise<void> {
    await this.update((state) => {
      this.#requireLease(state);
      const renewal = this.#renewal(state, 0.8);
      return renewal ? [renewal] : [];
    });
  }

  // Throws "conflict" while another worker holds the run. details.until says
  // when to come back.
  async acquire(terms: LeaseTerms): Promise<number> {
    const state = await this.update((current) => {
      const now = this.#clock.now();
      const { lease } = current;
      if (lease && lease.until > now && lease.seq > terms.abandonedSeq) {
        throw new GauntletError(
          "conflict",
          `run ${this.runId} is held by worker ${lease.worker}`,
          { details: { until: lease.until, worker: lease.worker } },
        );
      }
      return [
        {
          type: "lease.acquired",
          data: {
            epoch: current.epoch + 1,
            worker: terms.worker,
            until: now + terms.leaseMs,
          },
        },
      ];
    });
    this.#held = { epoch: state.epoch, leaseMs: terms.leaseMs };
    return state.epoch;
  }

  // Whether the lease still runs by this worker's own clock. Between two
  // appends nothing else would tell a worker that slept too long.
  isLeaseLive(): boolean {
    const { lease } = this.state;
    return (
      lease !== undefined &&
      lease.epoch === this.#held?.epoch &&
      lease.until > this.#clock.now()
    );
  }

  #requireLease(state: RunState): Lease {
    const held = this.#held;
    if (!held || state.lease?.epoch !== held.epoch) {
      throw leaseLost(this.runId, held?.epoch ?? 0);
    }
    return state.lease;
  }

  #renewal(state: RunState, left: number): RunEvent | undefined {
    const held = this.#held;
    const now = this.#clock.now();
    if (!held || !state.lease) return undefined;
    if (state.lease.until - now > held.leaseMs * left) return undefined;
    return {
      type: "lease.renewed",
      data: { epoch: held.epoch, until: now + held.leaseMs },
    };
  }

  // An event that cannot follow is a bug here, and it must not get into the
  // journal, where every later reader would stop at it.
  #check(state: RunState, events: readonly RunEvent[]): void {
    let next = state;
    const ts = this.#clock.now();
    for (const event of events) {
      try {
        next = reduce(next, { event, ts, seq: 0, version: next.version + 1 });
      } catch (error) {
        throw new GauntletError(
          "internal",
          `run ${this.runId} cannot take ${event.type}`,
          { cause: error },
        );
      }
    }
  }

  async #refresh(): Promise<void> {
    const records: JournalRecord[] = [];
    for await (const record of this.#journal.read({
      stream: this.#stream,
      from: this.#seq + 1,
    })) {
      records.push(record);
    }
    this.#fold(records);
  }

  #fold(records: readonly JournalRecord[]): void {
    for (const record of records) {
      this.#state = reduce(this.#state, toEntry(record));
      this.#seq = record.seq;
    }
  }
}

export function toEntry(record: JournalRecord) {
  const { seq, version, ts } = record;
  return { event: runEvents.decode(record), seq, version, ts };
}
