import path from "node:path";
import { GauntletError } from "../base/errors.ts";
import { canonicalJson, isRecord } from "../base/json.ts";
import {
  encodeFrame,
  type Frame,
  FrameReader,
  sha256Hex,
  TAG,
} from "./frame.ts";
import { hasCode, type JournalFile, type JournalFs, withFile } from "./fs.ts";
import { decodePayload, isCount, isHash } from "./record.ts";
import type { Head, JournalRecord } from "./types.ts";

export const FORMAT_VERSION = 1;
const NAME = /^segment-([0-9]{16})\.log$/;

// One file of records. The name is its first seq, so names sort in the order
// of the chain, and a gap between two files shows.
export type Segment = {
  readonly name: string;
  readonly firstSeq: number;
  // Just past the last complete frame.
  end: number;
  sealed: boolean;
};

export function segmentName(firstSeq: number): string {
  return `segment-${String(firstSeq).padStart(16, "0")}.log`;
}

export function firstSeqOf(name: string): number | undefined {
  const digits = NAME.exec(name)?.[1];
  return digits === undefined ? undefined : Number(digits);
}

export type SegmentHeader = {
  readonly journal: string;
  // The record before the first one of this file.
  readonly after: Head;
};

export function encodeHeader(header: SegmentHeader): Buffer {
  return encodeFrame(
    TAG.header,
    0,
    canonicalJson({
      format: "gauntlet-journal",
      version: FORMAT_VERSION,
      journal: header.journal,
      after: header.after,
    }),
  );
}

export function decodeHeader(payload: Buffer): SegmentHeader | undefined {
  const value = parseJsonOrNothing(payload);
  if (
    !isRecord(value) ||
    value.format !== "gauntlet-journal" ||
    value.version !== FORMAT_VERSION ||
    typeof value.journal !== "string"
  ) {
    return undefined;
  }
  const after = toHead(value.after);
  return after && { journal: value.journal, after };
}

export async function readHeader(
  file: JournalFile,
): Promise<SegmentHeader | undefined> {
  const frame = await new FrameReader(file, 0, await file.size()).next();
  return typeof frame === "object" && frame.tag === TAG.header
    ? decodeHeader(frame.payload)
    : undefined;
}

export function toHead(value: unknown): Head | undefined {
  if (!isRecord(value) || !isCount(value.seq) || !isHash(value.hash)) {
    return undefined;
  }
  return { seq: value.seq, hash: value.hash };
}

export function parseJsonOrNothing(payload: Buffer): unknown {
  try {
    return JSON.parse(payload.toString());
  } catch {
    return undefined;
  }
}

export function encodeHead(
  tag: typeof TAG.mark | typeof TAG.seal,
  at: number,
  head: Head,
): Buffer {
  return encodeFrame(tag, at, canonicalJson(head));
}

// Holds the chain to its own rules, one record at a time.
export class Chain {
  #head: Head;
  readonly #startOf: (stream: string) => number;
  readonly #versions = new Map<string, number>();

  // startOf is how far a stream was before the first record.
  constructor(start: Head, startOf: (stream: string) => number) {
    this.#head = start;
    this.#startOf = startOf;
  }

  get head(): Head {
    return this.#head;
  }

  versionOf(stream: string): number {
    return this.#versions.get(stream) ?? this.#startOf(stream);
  }

  // The streams with a record since the start.
  streams(): Iterable<string> {
    return this.#versions.keys();
  }

  // What is wrong with the record, and then goes on from it as if nothing
  // were, so that one break is reported once.
  accept(record: JournalRecord): string | undefined {
    const { seq, prev, stream, version } = record;
    let problem: string | undefined;
    const expected = this.versionOf(stream) + 1;
    if (seq !== this.#head.seq + 1) {
      problem = `record ${seq} follows record ${this.#head.seq}`;
    } else if (prev !== this.#head.hash) {
      problem = `the prev of record ${seq} is not the hash of the record before it`;
    } else if (version !== expected) {
      problem = `record ${seq} is version ${version} of ${stream}, which is at ${expected - 1}`;
    }
    this.#head = { seq, hash: record.hash };
    this.#versions.set(stream, version);
    return problem;
  }
}

// Bytes at the end of the last segment that a crash explains.
export type Torn = {
  readonly segment: string;
  // Where the last complete batch ends, and how much follows.
  readonly offset: number;
  readonly bytes: number;
  readonly reason: "incomplete record" | "incomplete batch";
};

export type SegmentScan = {
  readonly end: number;
  readonly sealed: boolean;
  // The last frame is a mark or a seal, so what is before it was synced.
  readonly clean: boolean;
  // Bytes known to have been synced when the last frame was written.
  readonly synced: number;
  readonly torn: Torn | undefined;
};

export type ScanOptions = {
  readonly fs: JournalFs;
  readonly dir: string;
  readonly name: string;
  readonly journal: string;
  // 0 reads the header too.
  readonly from: number;
  // Stop here, for a file that is being written to.
  readonly until?: number;
  // Only the last segment can end in a torn write.
  readonly last: boolean;
  readonly chain: Chain;
  onRecord(record: JournalRecord, offset: number, payload: string): void;
  // Throws, to stop at the first problem, or notes it, to go on.
  onProblem(seq: number, problem: string): void;
};

type Waiting = {
  readonly record: JournalRecord;
  readonly offset: number;
  readonly payload: string;
};

// Reads one segment from `from` to its end. A record is handed on when its
// whole batch is there.
//
// The rule that tells a torn write from damage: a write is torn only where
// nothing says it had been synced. Every frame states how much of the file
// was on disk when it was written. If the bytes at X are bad and an intact
// frame behind them was written after X was synced, a crash did not do that.
export function scanSegment(options: ScanOptions): Promise<SegmentScan> {
  const { fs, dir, name, chain, onProblem } = options;
  return withFile(fs, path.join(dir, name), "read", async (file) => {
    const size = options.until ?? (await file.size());
    const reader = new FrameReader(file, options.from, size);
    let waiting: Waiting[] = [];
    let end = options.from;
    let synced = options.from;
    let sealed = false;
    let clean = false;
    let torn: Torn | undefined;
    const problem = (text: string): void =>
      onProblem(chain.head.seq + waiting.length + 1, `${name}: ${text}`);

    if (options.from === 0) {
      const frame = await reader.next();
      const header =
        typeof frame === "object" &&
        frame.tag === TAG.header &&
        sha256Hex(frame.payload) === frame.hash
          ? decodeHeader(frame.payload)
          : undefined;
      if (!header) {
        problem("the header is damaged");
        if (frame === "damaged") await reader.skip();
      } else if (header.journal !== options.journal) {
        problem(`the segment belongs to journal ${header.journal}`);
      } else if (
        header.after.seq !== chain.head.seq ||
        header.after.hash !== chain.head.hash
      ) {
        problem(
          `the segment follows record ${header.after.seq}, and the chain before it does not end there`,
        );
      }
      end = reader.offset;
      synced = end;
    }

    for (;;) {
      const at = reader.offset;
      const frame = await reader.next();
      if (frame === undefined) break;
      if (frame === "damaged") {
        const start = waiting[0]?.offset ?? at;
        if (options.last && !sealed && (await isTorn(options, at, size))) {
          torn = {
            segment: name,
            offset: start,
            bytes: size - start,
            reason: "incomplete record",
          };
          waiting = [];
          break;
        }
        problem(`the bytes at ${at} are damaged`);
        waiting = [];
        await reader.skip();
        continue;
      }
      if (sealed) {
        problem(`there is a frame at ${at}, after the seal`);
        sealed = false;
      }
      if (frame.synced > at) {
        problem(`the frame at ${at} claims bytes after it were synced`);
      }
      if (frame.tag === TAG.more || frame.tag === TAG.record) {
        const item = decodeFrame(frame, problem);
        if (item) waiting.push(item);
        clean = false;
        synced = Math.max(synced, frame.synced);
        if (frame.tag === TAG.more) continue;
        for (const { record, offset, payload } of waiting) {
          const wrong = chain.accept(record);
          if (wrong !== undefined) onProblem(record.seq, `${name}: ${wrong}`);
          options.onRecord(record, offset, payload);
        }
        waiting = [];
      } else if (frame.tag === TAG.mark || frame.tag === TAG.seal) {
        if (waiting.length > 0) {
          problem(`the batch before ${at} has no end`);
          waiting = [];
        }
        const head = toHead(parseJsonOrNothing(frame.payload));
        if (
          sha256Hex(frame.payload) !== frame.hash ||
          head?.seq !== chain.head.seq ||
          head.hash !== chain.head.hash
        ) {
          problem(`the frame at ${at} names another head than the chain has`);
        }
        sealed = frame.tag === TAG.seal;
        clean = true;
        synced = at;
      } else {
        problem(`the frame at ${at} does not belong in a segment`);
      }
      end = frame.end;
    }

    if (waiting.length > 0) {
      const start = waiting[0]?.offset ?? end;
      if (options.last) {
        torn = {
          segment: name,
          offset: start,
          bytes: size - start,
          reason: "incomplete batch",
        };
      } else {
        problem(`the batch at ${start} has no end`);
      }
    }
    if (!options.last && !sealed) problem("the segment has no seal");
    return { end, sealed, clean, synced, torn };
  });
}

function decodeFrame(
  frame: Frame,
  problem: (text: string) => void,
): Waiting | undefined {
  if (sha256Hex(frame.payload) !== frame.hash) {
    problem(`the record at ${frame.offset} does not have the hash it states`);
    return undefined;
  }
  const payload = frame.payload.toString();
  try {
    const record = decodePayload(payload, frame.hash);
    return { record, offset: frame.offset, payload };
  } catch (error) {
    if (!(error instanceof GauntletError)) throw error;
    problem(`at ${frame.offset}: ${error.message}`);
    return undefined;
  }
}

async function isTorn(
  options: ScanOptions,
  at: number,
  size: number,
): Promise<boolean> {
  return withFile(
    options.fs,
    path.join(options.dir, options.name),
    "read",
    async (file) => {
      const reader = new FrameReader(file, at, size);
      for (;;) {
        const frame = await reader.next();
        if (frame === undefined) return true;
        if (frame === "damaged") await reader.skip();
        else if (frame.synced > at) return false;
      }
    },
  );
}

export function corrupt(seq: number, problem: string): never {
  throw new GauntletError("corrupt", problem, { details: { seq } });
}

// A file that was there a moment ago has gone to the archive.
export function goneOr(error: unknown): unknown {
  return hasCode(error, "ENOENT")
    ? new GauntletError(
        "unavailable",
        "a segment was archived in the meantime. Open the journal again",
        { cause: error },
      )
    : error;
}
