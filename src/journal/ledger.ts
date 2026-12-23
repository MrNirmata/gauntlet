import { GauntletError } from "../base/errors.ts";
import { sha256Hex } from "./frame.ts";
import {
  digestOf,
  encodePayload,
  isCount,
  type PreparedInput,
} from "./record.ts";
import type {
  AppendOptions,
  Head,
  JournalRecord,
  ReadOptions,
} from "./types.ts";

export type KeyEntry = { readonly seq: number; readonly digest: string };

type StreamState = {
  readonly name: string;
  readonly id: number;
  // Versions 1 to archived are not here any more.
  archived: number;
  seqs: number[];
  keys: Map<string, KeyEntry> | undefined;
};

// A record on its way to the disk.
export type Entry = {
  readonly record: JournalRecord;
  readonly digest: string | undefined;
  readonly payload: Buffer;
  readonly endsBatch: boolean;
};

export type AppendRequest = {
  readonly inputs: readonly PreparedInput[];
  readonly options: AppendOptions;
};

// For each input the entry written for it, or the seq of the record that was
// there under its key.
export type Outcome =
  | { readonly ok: true; readonly results: readonly (Entry | number)[] }
  | { readonly ok: false; readonly error: GauntletError };

// Plain data, for the index file and the anchor.
export type LedgerSnapshot = {
  readonly base: number;
  readonly head: Head;
  // Name and archived versions. The position in the list is the stream's id.
  readonly streams: readonly (readonly [string, number])[];
  // Stream id, key, seq, digest.
  readonly keys: readonly (readonly [number, string, number, string])[];
  // The stream id of each record after base.
  readonly streamOf: readonly number[];
};

// What the journal knows without reading a record: which stream every record
// is in, how far each stream is, and which keys are taken. No bodies.
export class Ledger {
  // Records up to and including base are in the archive.
  #base: number;
  #head: Head;
  readonly #streams = new Map<string, StreamState>();
  readonly #byId: StreamState[] = [];
  #streamOf: number[] = [];

  constructor(start: Head) {
    this.#base = start.seq;
    this.#head = start;
  }

  static restore(snapshot: LedgerSnapshot): Ledger {
    const ledger = new Ledger({ seq: snapshot.base, hash: "" });
    for (const [name, archived] of snapshot.streams) {
      ledger.#stream(name).archived = archived;
    }
    for (const id of snapshot.streamOf) {
      const stream = ledger.#byId[id];
      if (!stream) throw new GauntletError("corrupt", "no such stream");
      ledger.#streamOf.push(id);
      stream.seqs.push(snapshot.base + ledger.#streamOf.length);
    }
    for (const [id, key, seq, digest] of snapshot.keys) {
      const stream = ledger.#byId[id];
      if (!stream) throw new GauntletError("corrupt", "no such stream");
      stream.keys ??= new Map();
      stream.keys.set(key, { seq, digest });
    }
    ledger.#head = snapshot.head;
    return ledger;
  }

  snapshot(): LedgerSnapshot {
    const keys: (readonly [number, string, number, string])[] = [];
    for (const stream of this.#byId) {
      for (const [key, entry] of stream.keys ?? []) {
        keys.push([stream.id, key, entry.seq, entry.digest]);
      }
    }
    return {
      base: this.#base,
      head: this.#head,
      streams: this.#byId.map((stream) => [stream.name, stream.archived]),
      keys,
      streamOf: this.#streamOf,
    };
  }

  get base(): number {
    return this.#base;
  }

  get head(): Head {
    return this.#head;
  }

  version(name: string): number {
    const stream = this.#streams.get(name);
    return stream ? stream.archived + stream.seqs.length : 0;
  }

  key(name: string, key: string): KeyEntry | undefined {
    return this.#streams.get(name)?.keys?.get(key);
  }

  names(prefix = ""): readonly string[] {
    const names: string[] = [];
    for (const name of this.#streams.keys()) {
      if (name.startsWith(prefix)) names.push(name);
    }
    return names.sort();
  }

  // The caller has checked that the record is the next one.
  add(record: JournalRecord, digest?: string): void {
    const { seq, key, hash } = record;
    const stream = this.#stream(record.stream);
    stream.seqs.push(seq);
    this.#streamOf.push(stream.id);
    if (key !== undefined) {
      stream.keys ??= new Map();
      stream.keys.set(key, { seq, digest: digest ?? digestOf(record) });
    }
    this.#head = { seq, hash };
  }

  // Everything up to `seq` has gone to the archive. The lists are replaced
  // and not cut, because a read in progress walks the old ones.
  archiveTo(seq: number): void {
    for (const stream of this.#byId) {
      const keep = firstAtLeast(stream.seqs, seq + 1);
      if (keep === 0) continue;
      stream.archived += keep;
      stream.seqs = stream.seqs.slice(keep);
    }
    this.#streamOf = this.#streamOf.slice(seq - this.#base);
    this.#base = seq;
  }

  // The records a read asks for, oldest first, as of now. Types are not known
  // here.
  *select(options: ReadOptions): Generator<number> {
    const from = options.from ?? 1;
    const { stream: name, streamPrefix: prefix } = options;
    if (from <= this.#base) this.#refuseArchived(from, name, prefix);
    const last = this.#head.seq;
    if (name !== undefined) {
      if (prefix !== undefined && !name.startsWith(prefix)) return;
      const seqs = this.#streams.get(name)?.seqs ?? [];
      for (let at = firstAtLeast(seqs, from); at < seqs.length; at += 1) {
        const seq = seqs[at] as number;
        if (seq > last) return;
        yield seq;
      }
      return;
    }
    const base = this.#base;
    const streamOf = this.#streamOf;
    const wanted =
      prefix === undefined ? undefined : new Set<number>(this.#ids(prefix));
    for (let seq = Math.max(from, base + 1); seq <= last; seq += 1) {
      const id = streamOf[seq - base - 1] as number;
      if (wanted === undefined || wanted.has(id)) yield seq;
    }
  }

  // A reader that folds a stream and gets it without its beginning folds it
  // wrong and does not know.
  #refuseArchived(
    from: number,
    name: string | undefined,
    prefix: string | undefined,
  ): void {
    for (const stream of this.#byId) {
      if (stream.archived === 0) continue;
      if (name !== undefined && stream.name !== name) continue;
      if (prefix !== undefined && !stream.name.startsWith(prefix)) continue;
      throw new GauntletError(
        "not-found",
        `records up to ${this.#base} are in the archive. Read from ${this.#base + 1}, or read the archive`,
        { details: { from, firstSeq: this.#base + 1 } },
      );
    }
  }

  *#ids(prefix: string): Generator<number> {
    for (const stream of this.#byId) {
      if (stream.name.startsWith(prefix)) yield stream.id;
    }
  }

  #stream(name: string): StreamState {
    let stream = this.#streams.get(name);
    if (!stream) {
      stream = {
        name,
        id: this.#byId.length,
        archived: 0,
        seqs: [],
        keys: undefined,
      };
      this.#streams.set(name, stream);
      this.#byId.push(stream);
    }
    return stream;
  }
}

function firstAtLeast(sorted: readonly number[], value: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if ((sorted[middle] as number) < value) low = middle + 1;
    else high = middle;
  }
  return low;
}

type DraftStream = { version: number; readonly keys: Map<string, Entry> };

// Decides a group of appends against the ledger and against each other. The
// ledger learns of the entries only after they are written, so a group that
// fails leaves no trace.
export class Draft {
  readonly entries: Entry[] = [];
  readonly #ledger: Ledger;
  readonly #streams = new Map<string, DraftStream>();
  #head: Head;

  constructor(ledger: Ledger) {
    this.#ledger = ledger;
    this.#head = ledger.head;
  }

  admit(request: AppendRequest, ts: number): Outcome {
    const { inputs, options } = request;
    // Index of an earlier input of this request with the same key.
    const repeats = new Map<number, number>();
    const existing = new Map<number, Entry | number>();
    const own = new Map<string, number>();
    for (const [index, input] of inputs.entries()) {
      if (input.key === undefined) continue;
      const id = `${input.stream.length}:${input.stream}${input.key}`;
      const earlier = own.get(id);
      const written = this.#streams.get(input.stream)?.keys.get(input.key);
      const stored = this.#ledger.key(input.stream, input.key);
      const digest =
        earlier === undefined
          ? (written ?? stored)?.digest
          : inputs[earlier]?.digest;
      if (digest === undefined) {
        own.set(id, index);
        continue;
      }
      if (digest !== input.digest) {
        return refuse(
          `key ${input.key} of ${input.stream} was used for another record`,
          { stream: input.stream, key: input.key },
        );
      }
      if (earlier !== undefined) repeats.set(index, earlier);
      else if (written) existing.set(index, written);
      else if (stored) existing.set(index, stored.seq);
    }

    const fresh = inputs.length - repeats.size - existing.size;
    const target = inputs[0]?.stream;
    // A retry of an append that went through carries the version from before
    // it. It writes nothing, so there is no version to protect.
    if (
      fresh > 0 &&
      options.expectedVersion !== undefined &&
      target !== undefined
    ) {
      const actual = this.#version(target);
      if (actual !== options.expectedVersion) {
        return refuse(
          `${target} is at version ${actual}, not ${options.expectedVersion}`,
          {
            stream: target,
            expected: options.expectedVersion,
            actual,
          },
        );
      }
    }

    const results: (Entry | number)[] = [];
    let left = fresh;
    for (const [index, input] of inputs.entries()) {
      const repeat = repeats.get(index);
      const found =
        repeat === undefined ? existing.get(index) : results[repeat];
      if (found !== undefined) {
        results.push(found);
        continue;
      }
      left -= 1;
      results.push(this.#write(input, ts, left === 0));
    }
    return { ok: true, results };
  }

  #version(name: string): number {
    return this.#streams.get(name)?.version ?? this.#ledger.version(name);
  }

  #write(input: PreparedInput, ts: number, endsBatch: boolean): Entry {
    let stream = this.#streams.get(input.stream);
    if (!stream) {
      stream = { version: this.#version(input.stream), keys: new Map() };
      this.#streams.set(input.stream, stream);
    }
    stream.version += 1;
    const seq = this.#head.seq + 1;
    const { version } = stream;
    const prev = this.#head.hash;
    const payload = Buffer.from(
      encodePayload(input, { seq, version, ts, prev }),
    );
    const hash = sha256Hex(payload);
    const record: JournalRecord = {
      seq,
      version,
      ts,
      stream: input.stream,
      type: input.type,
      data: input.data,
      ...(input.key === undefined ? {} : { key: input.key }),
      prev,
      hash,
    };
    const entry = { record, digest: input.digest, payload, endsBatch };
    if (input.key !== undefined) stream.keys.set(input.key, entry);
    this.#head = { seq, hash };
    this.entries.push(entry);
    return entry;
  }
}

function refuse(
  message: string,
  details: Readonly<Record<string, unknown>>,
): Outcome {
  return {
    ok: false,
    error: new GauntletError("conflict", message, { details }),
  };
}

export function checkReadOptions(options: ReadOptions): void {
  if (options.from !== undefined && !isCount(options.from, 1)) {
    throw new GauntletError("invalid-argument", "from is a seq, from 1");
  }
  if (options.limit !== undefined && !isCount(options.limit)) {
    throw new GauntletError("invalid-argument", "limit is a count, from 0");
  }
}
