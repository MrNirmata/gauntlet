import type { Json } from "../base/json.ts";

// One record of the journal. hash covers every other field, prev included, so
// a record cannot be changed, dropped, or moved without breaking every hash
// after it.
export type JournalRecord = {
  // Position in the whole journal, from 1, with no gaps.
  readonly seq: number;
  // Position in its stream, from 1, with no gaps.
  readonly version: number;
  readonly ts: number;
  readonly stream: string;
  readonly type: string;
  readonly data: Json;
  // Appending a second record with the same key in the same stream returns the
  // first one and writes nothing.
  readonly key?: string;
  readonly prev: string;
  readonly hash: string;
};

export type AppendInput = {
  readonly stream: string;
  readonly type: string;
  readonly data: Json;
  readonly key?: string;
};

export type AppendOptions = {
  // The version the stream must be at. A mismatch is a "conflict" error and
  // nothing is written. This is what stops two workers from both owning a run.
  readonly expectedVersion?: number;
};

export type ReadOptions = {
  readonly stream?: string;
  readonly streamPrefix?: string;
  readonly types?: readonly string[];
  // First seq to return.
  readonly from?: number;
  readonly limit?: number;
};

export type Head = { readonly seq: number; readonly hash: string };

export type VerifyProblem = {
  readonly seq: number;
  readonly problem: string;
};

export type VerifyReport = {
  readonly ok: boolean;
  readonly records: number;
  readonly head: Head;
  readonly problems: readonly VerifyProblem[];
};

export type Journal = {
  // All of the records or none of them. Resolves when they are durable.
  append(
    records: readonly AppendInput[],
    options?: AppendOptions,
  ): Promise<readonly JournalRecord[]>;
  read(options?: ReadOptions): AsyncIterable<JournalRecord>;
  // 0 for a stream nothing was written to.
  version(stream: string): number;
  streams(prefix?: string): readonly string[];
  head(): Head;
  // Called after a record is durable, in seq order. Returns the unsubscribe.
  subscribe(listener: (record: JournalRecord) => void): () => void;
  verify(): Promise<VerifyReport>;
  close(): Promise<void>;
};

// Stream names used across modules. A prefix, a colon, and an id.
export const STREAMS = {
  run: "run:",
  guard: "guard:",
  approval: "approval:",
  eval: "eval:",
  desk: "desk:",
  risk: "risk:",
  evidence: "evidence:",
} as const;
