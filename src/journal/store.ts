import path from "node:path";
import { GauntletError, invariant, isGauntletError } from "../base/errors.ts";
import type { Catalog, Place } from "./catalog.ts";
import {
  CHECKPOINT_FILE,
  type Checkpoint,
  encodeCheckpoint,
} from "./checkpoint.ts";
import {
  FRAME_OVERHEAD,
  parseFrame,
  sha256Hex,
  TAG,
  writeFrame,
} from "./frame.ts";
import {
  AppendFile,
  ioError,
  type JournalFs,
  readAt,
  withFile,
  writeAtomic,
} from "./fs.ts";
import type { Entry } from "./ledger.ts";
import { decodePayload } from "./record.ts";
import {
  encodeHead,
  encodeHeader,
  goneOr,
  type Segment,
  segmentName,
} from "./segment.ts";
import type { Head, JournalRecord } from "./types.ts";

// How much one read takes in when the records it is after lie together.
const READ_BLOCK_BYTES = 256 * 1024;

export type StoreOptions = {
  readonly fs: JournalFs;
  readonly dir: string;
  readonly catalog: Catalog;
  readonly segmentBytes: number;
  // Runs when all there is lies in sealed segments, before the next record.
  onSealed?(): Promise<void>;
};

// The segments as files: appends to the last one, and reads from all of them.
export class SegmentStore {
  readonly #fs: JournalFs;
  readonly #dir: string;
  readonly #catalog: Catalog;
  readonly #segmentBytes: number;
  readonly #onSealed: (() => Promise<void>) | undefined;
  #active: AppendFile | undefined;
  #checkpoints: AppendFile | undefined;
  // The head of what is written. It is ahead of the ledger while a group is
  // on its way.
  #head: Head;
  #marked = false;
  #failure: GauntletError | undefined;

  constructor(options: StoreOptions) {
    this.#fs = options.fs;
    this.#dir = options.dir;
    this.#catalog = options.catalog;
    this.#segmentBytes = options.segmentBytes;
    this.#onSealed = options.onSealed;
    this.#head = options.catalog.ledger.head;
  }

  get failure(): GauntletError | undefined {
    return this.#failure;
  }

  get dirty(): boolean {
    return this.#active !== undefined && this.#active.synced < this.#active.end;
  }

  // The first segment of a journal, with no record in it.
  create(): Promise<void> {
    return this.#guard(async () => {
      await this.#createSegment();
    });
  }

  // Goes on writing where recovery left off. What is there is on disk.
  async resume(marked: boolean): Promise<void> {
    const last = this.#catalog.last;
    if (last && !last.sealed) {
      const file = await this.#fs.open(
        path.join(this.#dir, last.name),
        "update",
      );
      this.#active = new AppendFile(file, last.name, last.end);
      this.#marked = marked;
    }
  }

  async resumeCheckpoints(end: number | undefined): Promise<void> {
    if (end === undefined) return;
    const file = await this.#fs.open(
      path.join(this.#dir, CHECKPOINT_FILE),
      "update",
    );
    this.#checkpoints = new AppendFile(file, CHECKPOINT_FILE, end);
  }

  // One group goes to one segment, so that a group that fails is undone in
  // one place.
  write(entries: readonly Entry[], sync: boolean): Promise<void> {
    return this.#guard(async () => {
      let size = 0;
      for (const entry of entries)
        size += FRAME_OVERHEAD + entry.payload.length;
      const last = this.#catalog.last;
      const isFull =
        this.#active !== undefined &&
        last !== undefined &&
        this.#head.seq >= last.firstSeq &&
        this.#active.end + size > this.#segmentBytes;
      if (isFull) await this.#sealActive();
      const active = this.#active ?? (await this.#createSegment());
      const segment = this.#catalog.last;
      invariant(segment, "there is a segment to write to");

      const bytes = Buffer.allocUnsafe(size);
      const offsets: number[] = [];
      let at = 0;
      for (const { record, payload, endsBatch } of entries) {
        offsets.push(active.end + at);
        const tag = endsBatch ? TAG.record : TAG.more;
        at = writeFrame(bytes, at, tag, active.synced, record.hash, payload);
      }
      await active.append(bytes);
      this.#marked = false;
      if (sync) await active.sync();
      segment.end = active.end;
      this.#catalog.addOffsets(entries, segment, offsets);
      const { seq, hash } = (entries.at(-1) as Entry).record;
      this.#head = { seq, hash };
    });
  }

  sync(): Promise<void> {
    return this.#guard(async () => this.#active?.sync());
  }

  // Makes the file end on a frame that says everything before it is on disk.
  // Damage to the last records is then damage, and does not pass for a torn
  // write.
  mark(): Promise<void> {
    return this.#guard(async () => {
      const active = this.#active;
      const segment = this.#catalog.last;
      if (!active || !segment || this.#marked) return;
      await active.sync();
      await active.append(encodeHead(TAG.mark, active.end, this.#head));
      await active.sync();
      segment.end = active.end;
      this.#marked = true;
    });
  }

  // False when there is nothing in the last segment to seal.
  seal(): Promise<boolean> {
    return this.#guard(async () => {
      const last = this.#catalog.last;
      if (!this.#active || !last || this.#head.seq < last.firstSeq) {
        return false;
      }
      await this.#sealActive();
      return true;
    });
  }

  writeCheckpoint(checkpoint: Checkpoint): Promise<void> {
    return this.#guard(async () => {
      // A checkpoint for records that a crash can still take would make the
      // journal look cut off.
      await this.#active?.sync();
      if (!this.#checkpoints) {
        const file = path.join(this.#dir, CHECKPOINT_FILE);
        await writeAtomic(this.#fs, file, new Uint8Array());
        await this.resumeCheckpoints(0);
      }
      const log = this.#checkpoints;
      invariant(log, "the checkpoint file is open");
      await log.append(encodeCheckpoint(checkpoint, log.end));
      await log.sync();
    });
  }

  async close(): Promise<void> {
    const files = [this.#active, this.#checkpoints];
    this.#active = undefined;
    this.#checkpoints = undefined;
    for (const file of files) await file?.close();
  }

  // Reads what lies together in one go.
  async *load(seqs: Iterable<number>): AsyncGenerator<JournalRecord> {
    const iterator = seqs[Symbol.iterator]();
    let next = iterator.next();
    while (!next.done) {
      const first = this.#catalog.locate(next.value);
      const wanted: [number, Place][] = [[next.value, first]];
      let end = first.end;
      for (;;) {
        next = iterator.next();
        if (next.done) break;
        const place = this.#catalog.locate(next.value);
        if (
          place.segment !== first.segment ||
          place.end - first.start > READ_BLOCK_BYTES
        ) {
          break;
        }
        wanted.push([next.value, place]);
        end = place.end;
      }
      const block = await this.#readBlock(first.segment, first.start, end);
      for (const [seq, place] of wanted) {
        yield readRecord(block, place.start - first.start, seq);
      }
    }
  }

  async #readBlock(
    segment: Segment,
    from: number,
    to: number,
  ): Promise<Buffer> {
    try {
      return await withFile(
        this.#fs,
        path.join(this.#dir, segment.name),
        "read",
        (file) => readAt(file, from, to),
      );
    } catch (error) {
      throw goneOr(error);
    }
  }

  async #sealActive(): Promise<void> {
    const active = this.#active;
    const segment = this.#catalog.last;
    invariant(active && segment, "there is a segment to seal");
    await active.sync();
    await active.append(encodeHead(TAG.seal, active.end, this.#head));
    await active.sync();
    segment.end = active.end;
    segment.sealed = true;
    this.#active = undefined;
    await active.close();
    await this.#onSealed?.();
  }

  async #createSegment(): Promise<AppendFile> {
    const firstSeq = this.#head.seq + 1;
    const name = segmentName(firstSeq);
    const file = path.join(this.#dir, name);
    const header = encodeHeader({
      journal: this.#catalog.journal,
      after: this.#head,
    });
    // The header is on disk before the name is, so a segment with a damaged
    // header is damaged and never just new.
    await writeAtomic(this.#fs, file, header);
    this.#catalog.addSegment({
      name,
      firstSeq,
      end: header.length,
      sealed: false,
    });
    const active = new AppendFile(
      await this.#fs.open(file, "update"),
      name,
      header.length,
    );
    this.#active = active;
    this.#marked = false;
    return active;
  }

  // The first error that is not to be retried ends all writing.
  async #guard<T>(task: () => Promise<T>): Promise<T> {
    if (this.#failure) throw this.#failure;
    try {
      return await task();
    } catch (caught) {
      const error = isGauntletError(caught)
        ? caught
        : ioError("cannot write the journal", caught);
      if (!error.retryable) this.#failure = error;
      throw error;
    }
  }
}

function readRecord(block: Buffer, at: number, seq: number): JournalRecord {
  const frame = parseFrame(block, at, block.length);
  if (
    typeof frame !== "string" &&
    (frame.tag === TAG.record || frame.tag === TAG.more) &&
    sha256Hex(frame.payload) === frame.hash
  ) {
    const record = decodePayload(frame.payload.toString(), frame.hash);
    if (record.seq === seq) return record;
  }
  throw new GauntletError("corrupt", `record ${seq} is damaged on disk`, {
    details: { seq },
  });
}
