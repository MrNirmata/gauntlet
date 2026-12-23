import type { Clock } from "../base/clock.ts";
import { GauntletError, messageOf, toGauntletError } from "../base/errors.ts";
import type { Logger } from "../base/log.ts";
import {
  type AppendRequest,
  checkReadOptions,
  Draft,
  type Entry,
  type Ledger,
  type Outcome,
} from "./ledger.ts";
import {
  isCount,
  MAX_BATCH_BYTES,
  MAX_BATCH_RECORDS,
  prepareInput,
} from "./record.ts";
import type {
  AppendInput,
  AppendOptions,
  Head,
  JournalRecord,
  ReadOptions,
} from "./types.ts";

// What waits for the disk at one time. An append past it is refused, so a
// disk that stands still does not fill the memory.
const MAX_PENDING_BYTES = 128 * 1024 * 1024;
const MAX_PENDING_APPENDS = 100_000;
// What a frame and the fields around the data come to, roughly.
const RECORD_OVERHEAD = 400;

// Where the records go. The core decides, the backend stores.
export type Backend = {
  // Set when a write failed in a way that leaves the disk in doubt. From then
  // on the journal is read-only.
  readonly failure: GauntletError | undefined;
  // How much one group may hold.
  readonly groupBytes: number;
  // All of the entries, as durable as the backend promises, or an error. A
  // retryable error means that none of them is stored.
  write(entries: readonly Entry[]): Promise<void>;
  // The ledger has them. Runs before the next group.
  written(): Promise<void>;
  load(seqs: Iterable<number>): AsyncIterable<JournalRecord>;
  close(): Promise<void>;
};

type Pending = AppendRequest & {
  readonly bytes: number;
  resolve(records: Promise<readonly JournalRecord[]>): void;
  reject(error: GauntletError): void;
};

export type CoreOptions = {
  readonly ledger: Ledger;
  readonly backend: Backend;
  readonly clock: Clock;
  readonly logger: Logger;
};

// One loop does all the writing. While a group is on its way to the disk the
// next one gathers, and it shares one sync.
export class JournalCore {
  readonly ledger: Ledger;
  readonly #backend: Backend;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #listeners = new Map<symbol, (record: JournalRecord) => void>();
  readonly #tasks: (() => Promise<void>)[] = [];
  #queue: Pending[] = [];
  #pendingBytes = 0;
  #running = false;
  #closing: Promise<void> | undefined;

  constructor(options: CoreOptions) {
    this.ledger = options.ledger;
    this.#backend = options.backend;
    this.#clock = options.clock;
    this.#logger = options.logger;
  }

  async append(
    inputs: readonly AppendInput[],
    options: AppendOptions = {},
  ): Promise<readonly JournalRecord[]> {
    this.#refuseWhenClosed();
    const { expectedVersion } = options;
    if (expectedVersion !== undefined) {
      if (!isCount(expectedVersion)) {
        throw new GauntletError(
          "invalid-argument",
          "expectedVersion is a version, from 0",
        );
      }
      if (new Set(inputs.map((input) => input.stream)).size !== 1) {
        throw new GauntletError(
          "invalid-argument",
          "expectedVersion needs records of exactly one stream",
        );
      }
    }
    if (inputs.length === 0) return [];
    if (inputs.length > MAX_BATCH_RECORDS) {
      throw new GauntletError(
        "limit-exceeded",
        `a batch holds at most ${MAX_BATCH_RECORDS} records`,
      );
    }
    const prepared = inputs.map(prepareInput);
    let bytes = prepared.length * RECORD_OVERHEAD;
    for (const input of prepared) bytes += input.bytes;
    if (bytes > MAX_BATCH_BYTES) {
      throw new GauntletError(
        "limit-exceeded",
        `a batch holds at most ${MAX_BATCH_BYTES} bytes`,
      );
    }
    if (
      this.#queue.length >= MAX_PENDING_APPENDS ||
      (this.#queue.length > 0 && this.#pendingBytes + bytes > MAX_PENDING_BYTES)
    ) {
      throw new GauntletError(
        "limit-exceeded",
        "too many appends are waiting for the disk",
        { retryable: true },
      );
    }
    return new Promise((resolve, reject) => {
      this.#pendingBytes += bytes;
      this.#queue.push({ inputs: prepared, options, bytes, resolve, reject });
      this.#start();
    });
  }

  // Runs between two groups. Then the ledger and the disk agree, and nothing
  // else writes.
  exclusive<T>(task: () => Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      if (this.#closing) {
        reject(closed());
        return;
      }
      this.#tasks.push(async () => {
        try {
          resolve(await task());
        } catch (error) {
          reject(error);
        }
      });
      this.#start();
    });
  }

  async *read(options: ReadOptions = {}): AsyncGenerator<JournalRecord> {
    checkReadOptions(options);
    this.#refuseWhenClosed();
    const { types, limit } = options;
    let left = limit ?? Number.POSITIVE_INFINITY;
    if (left === 0) return;
    const seqs = this.ledger.select(options);
    // With no filter on the type the limit is known before anything is read.
    const wanted = types === undefined ? take(seqs, left) : seqs;
    const accepted = types === undefined ? undefined : new Set(types);
    for await (const record of this.#backend.load(wanted)) {
      if (accepted !== undefined && !accepted.has(record.type)) continue;
      yield record;
      left -= 1;
      if (left === 0) return;
    }
  }

  head(): Head {
    return this.ledger.head;
  }

  version(stream: string): number {
    return this.ledger.version(stream);
  }

  streams(prefix?: string): readonly string[] {
    return this.ledger.names(prefix);
  }

  subscribe(listener: (record: JournalRecord) => void): () => void {
    const id = Symbol("listener");
    this.#listeners.set(id, listener);
    return () => {
      this.#listeners.delete(id);
    };
  }

  // A listener that throws has no say over the append, or over the other
  // listeners.
  notify(record: JournalRecord): void {
    for (const listener of [...this.#listeners.values()]) {
      try {
        listener(record);
      } catch (error) {
        this.#logger.error("a journal listener threw", {
          seq: record.seq,
          error: messageOf(error),
        });
      }
    }
  }

  // Appends that were made before are finished first.
  close(): Promise<void> {
    this.#closing ??= new Promise((resolve, reject) => {
      this.#onIdle = async () => {
        try {
          await this.#backend.close();
          resolve();
        } catch (error) {
          reject(error);
        } finally {
          this.#listeners.clear();
        }
      };
      this.#start();
    });
    return this.#closing;
  }

  #onIdle: (() => Promise<void>) | undefined;

  #refuseWhenClosed(): void {
    if (this.#closing) throw closed();
  }

  #start(): void {
    if (this.#running) return;
    this.#running = true;
    void this.#run();
  }

  // Never rejects: every task and every append hears of its own failure.
  async #run(): Promise<void> {
    // The appends of one turn of the event loop go in one group.
    await Promise.resolve();
    for (;;) {
      const task = this.#tasks.shift();
      if (task) {
        await task();
        continue;
      }
      const group = this.#nextGroup();
      if (group.length === 0) break;
      await this.#commit(group);
    }
    this.#running = false;
    const last = this.#onIdle;
    this.#onIdle = undefined;
    await last?.();
  }

  #nextGroup(): Pending[] {
    let count = 0;
    let bytes = 0;
    for (const pending of this.#queue) {
      if (count > 0 && bytes + pending.bytes > this.#backend.groupBytes) break;
      count += 1;
      bytes += pending.bytes;
    }
    const group = this.#queue.slice(0, count);
    this.#queue = this.#queue.slice(count);
    this.#pendingBytes -= bytes;
    return group;
  }

  async #commit(group: readonly Pending[]): Promise<void> {
    const draft = new Draft(this.ledger);
    const outcomes: Outcome[] = [];
    try {
      if (this.#backend.failure) throw poisoned(this.#backend.failure);
      for (const pending of group) {
        outcomes.push(draft.admit(pending, this.#clock.now()));
      }
      if (draft.entries.length > 0) await this.#backend.write(draft.entries);
    } catch (caught) {
      // Also for an append that was refused: it may have been refused because
      // of one that is now not there.
      const error = toGauntletError(caught);
      for (const pending of group) pending.reject(error);
      return;
    }
    for (const entry of draft.entries) {
      this.ledger.add(entry.record, entry.digest);
    }
    if (this.#listeners.size > 0) {
      for (const entry of draft.entries) this.notify(entry.record);
    }
    for (const [index, pending] of group.entries()) {
      const outcome = outcomes[index] as Outcome;
      if (outcome.ok) pending.resolve(this.#collect(outcome.results));
      else pending.reject(outcome.error);
    }
    try {
      await this.#backend.written();
    } catch (error) {
      this.#logger.error("the journal failed after an append", {
        error: messageOf(error),
      });
    }
  }

  async #collect(
    results: readonly (Entry | number)[],
  ): Promise<readonly JournalRecord[]> {
    const records: JournalRecord[] = [];
    for (const result of results) {
      if (typeof result !== "number") {
        records.push(result.record);
        continue;
      }
      if (result <= this.ledger.base) {
        throw new GauntletError(
          "not-found",
          `the key was used by record ${result}, which is in the archive. Nothing was written`,
          { details: { seq: result } },
        );
      }
      for await (const record of this.#backend.load([result])) {
        records.push(record);
      }
    }
    return records;
  }
}

function* take(seqs: Iterable<number>, count: number): Generator<number> {
  let left = count;
  for (const seq of seqs) {
    yield seq;
    left -= 1;
    if (left <= 0) return;
  }
}

function closed(): GauntletError {
  return new GauntletError("unavailable", "the journal is closed", {
    retryable: false,
  });
}

function poisoned(failure: GauntletError): GauntletError {
  return new GauntletError(
    failure.code,
    `the journal takes no more records: ${failure.message}`,
    { cause: failure, retryable: false },
  );
}
