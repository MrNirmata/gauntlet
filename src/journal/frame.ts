import { hash as hashOnce } from "node:crypto";
import { crc32c } from "./crc32c.ts";
import type { JournalFile } from "./fs.ts";

// Every file of a journal is made of frames, one to a line:
//
//   tag length crc synced hash payload\n
//
// The payload is canonical JSON, which escapes line breaks, so a line break
// always ends a frame. hash is the SHA-256 of the payload. crc covers all of
// the line but itself. synced is how many bytes of this file were known to be
// on disk when the frame was written, and it is what tells a torn write from
// damage: see segment.ts.
export const TAG = {
  header: "H",
  // A record with more of its batch after it, and the last one of a batch.
  more: "+",
  record: ".",
  // Written when the journal is closed.
  mark: "=",
  // The last frame of a segment that gets no more records.
  seal: "#",
  checkpoint: "K",
  anchor: "A",
  index: "I",
} as const;

export type Tag = (typeof TAG)[keyof typeof TAG];

const TAGS: ReadonlySet<string> = new Set(Object.values(TAG));

// tag, 3 numbers of 8 digits, 64 digits of hash, and a space after each.
const PREFIX_BYTES = 94;
export const FRAME_OVERHEAD = PREFIX_BYTES + 1;
const CRC_AT = 11;
const CRC_END = 19;
const LINE_FEED = 0x0a;
const SPACE = 0x20;

// Above anything the journal writes. A damaged length is not a reason to
// read gigabytes.
export const MAX_PAYLOAD_BYTES = 256 * 1024 * 1024;
const READ_CHUNK_BYTES = 1024 * 1024;

export type Frame = {
  readonly tag: Tag;
  // Where the frame starts in its file, and where the next one does.
  readonly offset: number;
  readonly end: number;
  readonly synced: number;
  readonly hash: string;
  // A view of the read buffer. It is overwritten by the next read.
  readonly payload: Buffer;
};

export function sha256Hex(bytes: Uint8Array | string): string {
  return hashOnce("sha256", bytes, "hex");
}

function hex8(value: number): string {
  return value.toString(16).padStart(8, "0");
}

export function writeFrame(
  target: Buffer,
  at: number,
  tag: Tag,
  synced: number,
  hash: string,
  payload: Uint8Array,
): number {
  const end = at + PREFIX_BYTES + payload.length;
  target.write(
    `${tag} ${hex8(payload.length)} 00000000 ${hex8(synced)} ${hash} `,
    at,
    "latin1",
  );
  target.set(payload, at + PREFIX_BYTES);
  target.write(hex8(frameCrc(target, at, end)), at + CRC_AT, "latin1");
  target[end] = LINE_FEED;
  return end + 1;
}

export function encodeFrame(tag: Tag, synced: number, payload: string): Buffer {
  const bytes = Buffer.from(payload);
  const frame = Buffer.allocUnsafe(FRAME_OVERHEAD + bytes.length);
  writeFrame(frame, 0, tag, synced, sha256Hex(bytes), bytes);
  return frame;
}

function frameCrc(buffer: Buffer, at: number, end: number): number {
  const seed = crc32c(buffer, at, at + CRC_AT);
  return crc32c(buffer, at + CRC_END, end, seed);
}

// "short" when the bytes up to `limit` could be the start of a frame.
export function parseFrame(
  buffer: Buffer,
  at: number,
  limit: number,
  fileOffset = at,
): Frame | "short" | "damaged" {
  if (limit - at < FRAME_OVERHEAD) return "short";
  const prefix = buffer.toString("latin1", at, at + PREFIX_BYTES);
  const digits = prefix.slice(2, 10);
  if (!TAGS.has(prefix[0] as string) || !/^[0-9a-f]{8}$/.test(digits)) {
    return "damaged";
  }
  const length = Number.parseInt(digits, 16);
  if (length > MAX_PAYLOAD_BYTES) return "damaged";
  const end = at + PREFIX_BYTES + length;
  if (end >= limit) return "short";
  if (
    buffer[end] !== LINE_FEED ||
    prefix.slice(CRC_AT, CRC_END) !== hex8(frameCrc(buffer, at, end))
  ) {
    return "damaged";
  }
  return {
    tag: prefix[0] as Tag,
    offset: fileOffset,
    end: fileOffset + FRAME_OVERHEAD + length,
    synced: Number.parseInt(prefix.slice(20, 28), 16),
    hash: prefix.slice(29, 93),
    payload: buffer.subarray(at + PREFIX_BYTES, end),
  };
}

function looksLikePrefix(buffer: Buffer, at: number): boolean {
  return (
    buffer[at + 1] === SPACE &&
    buffer[at + 10] === SPACE &&
    buffer[at + 19] === SPACE &&
    buffer[at + 28] === SPACE &&
    buffer[at + 93] === SPACE &&
    TAGS.has(String.fromCharCode(buffer[at] as number))
  );
}

// Walks the frames of a file up to `size`, whatever is written behind it in
// the meantime.
export class FrameReader {
  readonly #file: JournalFile;
  readonly #size: number;
  #buffer: Buffer = Buffer.allocUnsafe(0);
  #bufferAt: number;
  #offset: number;

  constructor(file: JournalFile, from: number, size: number) {
    this.#file = file;
    this.#size = size;
    this.#bufferAt = from;
    this.#offset = from;
  }

  // The start of the next frame.
  get offset(): number {
    return this.#offset;
  }

  // "damaged" leaves the position where it is. skip() goes on from there.
  async next(): Promise<Frame | "damaged" | undefined> {
    for (;;) {
      if (this.#offset >= this.#size) return undefined;
      const frame = parseFrame(
        this.#buffer,
        this.#offset - this.#bufferAt,
        this.#buffer.length,
        this.#offset,
      );
      if (frame === "short") {
        if (await this.#fill()) continue;
        return "damaged";
      }
      if (frame !== "damaged") this.#offset = frame.end;
      return frame;
    }
  }

  // To the next place that looks like the start of a frame. Every byte is
  // tried, not only what follows a line break: the damage can be the line
  // break itself.
  async skip(): Promise<void> {
    this.#offset += 1;
    for (;;) {
      const buffer = this.#buffer;
      let at = this.#offset - this.#bufferAt;
      for (; at + PREFIX_BYTES <= buffer.length; at += 1) {
        if (looksLikePrefix(buffer, at)) {
          this.#offset = this.#bufferAt + at;
          return;
        }
      }
      this.#offset = this.#bufferAt + at;
      if (!(await this.#fill())) {
        this.#offset = this.#size;
        return;
      }
    }
  }

  // Keeps what is not consumed and reads at least as much again, so a frame
  // of any length takes a number of reads that grows with its logarithm.
  async #fill(): Promise<boolean> {
    const kept = this.#buffer.subarray(this.#offset - this.#bufferAt);
    const readAt = this.#offset + kept.length;
    const want = Math.min(
      this.#size - readAt,
      Math.max(READ_CHUNK_BYTES, kept.length),
    );
    if (want <= 0) return false;
    const next = Buffer.allocUnsafe(kept.length + want);
    kept.copy(next);
    let filled = kept.length;
    while (filled < next.length) {
      const count = await this.#file.read(
        next.subarray(filled),
        this.#offset + filled,
      );
      if (count === 0) break;
      filled += count;
    }
    this.#buffer = next.subarray(0, filled);
    this.#bufferAt = this.#offset;
    return filled > kept.length;
  }
}
