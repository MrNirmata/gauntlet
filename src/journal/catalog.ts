import { GauntletError, invariant } from "../base/errors.ts";
import type { Entry } from "./ledger.ts";
import { Ledger } from "./ledger.ts";
import type { Segment } from "./segment.ts";
import type { Head, JournalRecord } from "./types.ts";

export type Place = {
  readonly segment: Segment;
  readonly start: number;
  // No earlier than the end of the frame. A mark can lie in between.
  readonly end: number;
};

// The ledger, and where on disk each of its records is.
export class Catalog {
  readonly journal: string;
  readonly ledger: Ledger;
  // In the order of the chain. Only the last can be open.
  #segments: Segment[];
  // Of each record after ledger.base, its offset in its segment.
  #offsets: number[];

  constructor(
    journal: string,
    ledger: Ledger,
    segments: readonly Segment[] = [],
    offsets: readonly number[] = [],
  ) {
    this.journal = journal;
    this.ledger = ledger;
    this.#segments = [...segments];
    this.#offsets = [...offsets];
  }

  static empty(journal: string, start: Head): Catalog {
    return new Catalog(journal, new Ledger(start));
  }

  get segments(): readonly Segment[] {
    return this.#segments;
  }

  get offsets(): readonly number[] {
    return this.#offsets;
  }

  get last(): Segment | undefined {
    return this.#segments.at(-1);
  }

  addSegment(segment: Segment): void {
    this.#segments.push(segment);
  }

  addRecord(record: JournalRecord, offset: number): void {
    this.#offsets.push(offset);
    this.ledger.add(record);
  }

  // The ledger learns of these from the core, once the group is through.
  addOffsets(
    entries: readonly Entry[],
    segment: Segment,
    offsets: readonly number[],
  ): void {
    invariant(segment === this.last, "records go to the last segment");
    invariant(entries.length === offsets.length, "one offset for each record");
    for (const offset of offsets) this.#offsets.push(offset);
  }

  locate(seq: number): Place {
    const index = seq - this.ledger.base - 1;
    const start = this.#offsets[index];
    const at = this.#segmentAt(seq);
    const segment = this.#segments[at];
    if (index < 0 || start === undefined || segment === undefined) {
      throw new GauntletError("not-found", `record ${seq} is not here`, {
        details: { seq },
      });
    }
    const next = this.#segments[at + 1];
    const isLast = next !== undefined && next.firstSeq === seq + 1;
    const end = isLast
      ? segment.end
      : (this.#offsets[index + 1] ?? segment.end);
    return { segment, start, end };
  }

  // The last seq that is in a segment of the list.
  lastSeqOf(segment: Segment): number {
    const next = this.#segments[this.#segments.indexOf(segment) + 1];
    return next ? next.firstSeq - 1 : this.ledger.head.seq;
  }

  // Forgets the segments up to seq, which is the last of one of them.
  archiveTo(seq: number): readonly Segment[] {
    const gone = this.#segments.filter(
      (item) => item.firstSeq <= seq && this.lastSeqOf(item) <= seq,
    );
    const base = this.ledger.base;
    this.ledger.archiveTo(seq);
    this.#offsets = this.#offsets.slice(seq - base);
    this.#segments = this.#segments.filter((item) => !gone.includes(item));
    return gone;
  }

  #segmentAt(seq: number): number {
    let low = 0;
    let high = this.#segments.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if ((this.#segments[middle] as Segment).firstSeq <= seq) low = middle + 1;
      else high = middle;
    }
    return low - 1;
  }
}
