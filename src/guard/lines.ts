import type { Readable, Writable } from "node:stream";
import { deferred } from "../base/async.ts";
import { GauntletError } from "../base/errors.ts";

export type Line =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly problem: "too-long" | "not-utf8" };

const NEWLINE = 0x0a;

// Cuts a byte stream into lines. A line past the limit is dropped up to its
// end and reported once, and the lines after it are read as before. The bytes
// are decoded a line at a time, since a chunk can end inside a character.
export class LineSplitter {
  readonly #limit: number;
  readonly #decoder = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  });
  #parts: Buffer[] = [];
  #held = 0;
  #skipping = false;

  constructor(limitBytes: number) {
    this.#limit = limitBytes;
  }

  push(chunk: Buffer): Line[] {
    const lines: Line[] = [];
    let start = 0;
    for (;;) {
      const end = chunk.indexOf(NEWLINE, start);
      const part = chunk.subarray(start, end === -1 ? undefined : end);
      if (!this.#skipping && this.#held + part.length > this.#limit) {
        this.#skipping = true;
        this.#parts = [];
        this.#held = 0;
        lines.push({ ok: false, problem: "too-long" });
      }
      if (!this.#skipping && part.length > 0) {
        // A copy when it is kept: the chunk is 64 KiB, the rest of a line may
        // be ten bytes.
        this.#parts.push(end === -1 ? Buffer.from(part) : part);
        this.#held += part.length;
      }
      if (end === -1) return lines;
      if (!this.#skipping) this.#take(lines);
      this.#skipping = false;
      start = end + 1;
    }
  }

  // What came after the last line break. A writer that was cut off leaves
  // half a message here, and one that ends without a line break a whole one.
  end(): Line[] {
    const lines: Line[] = [];
    if (!this.#skipping) this.#take(lines);
    return lines;
  }

  #take(lines: Line[]): void {
    const bytes =
      this.#parts.length === 1
        ? (this.#parts[0] as Buffer)
        : Buffer.concat(this.#parts, this.#held);
    this.#parts = [];
    this.#held = 0;
    if (bytes.length === 0) return;
    let text: string;
    try {
      text = this.#decoder.decode(bytes);
    } catch {
      lines.push({ ok: false, problem: "not-utf8" });
      return;
    }
    if (text.trim() !== "") lines.push({ ok: true, text });
  }
}

export function readLines(
  stream: Readable,
  limitBytes: number,
  onLine: (line: Line) => void,
): Promise<void> {
  const splitter = new LineSplitter(limitBytes);
  const ended = deferred<void>();
  let open = true;
  const finish = (): void => {
    if (!open) return;
    open = false;
    for (const line of splitter.end()) onLine(line);
    ended.resolve();
  };
  stream.on("data", (chunk: Buffer | string) => {
    if (!open) return;
    const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    for (const line of splitter.push(bytes)) onLine(line);
  });
  stream.on("end", finish);
  stream.on("close", finish);
  stream.on("error", finish);
  return ended.promise;
}

// Writes whole lines and knows how much the reader has not taken yet.
export class LineWriter {
  readonly #stream: Writable;
  readonly #maxPending: number;
  #pending = 0;
  #failure: Error | undefined;

  constructor(stream: Writable, maxPendingBytes: number) {
    this.#stream = stream;
    this.#maxPending = maxPendingBytes;
    // Without a listener a broken pipe ends the process.
    stream.on("error", (error: Error) => {
      this.#failure ??= error;
    });
    stream.on("close", () => {
      this.#failure ??= new Error("the stream is closed");
    });
  }

  get pendingBytes(): number {
    return this.#pending;
  }

  // Resolves when the reader's side has the line. A caller that waits for it
  // before it takes on more work is as slow as the reader, and holds no more
  // than one line.
  write(line: string): Promise<void> {
    if (this.#failure) return Promise.reject(gone(this.#failure));
    const bytes = Buffer.from(`${line}\n`);
    if (this.#pending > 0 && this.#pending + bytes.length > this.#maxPending) {
      return Promise.reject(
        new GauntletError("limit-exceeded", "the other side is not reading", {
          retryable: true,
        }),
      );
    }
    this.#pending += bytes.length;
    return new Promise((resolve, reject) => {
      this.#stream.write(bytes, (error) => {
        this.#pending -= bytes.length;
        if (error) reject(gone(error));
        else resolve();
      });
    });
  }

  // For what the reader can do without. False when it was left out.
  offer(line: string): boolean {
    if (this.#failure || this.#pending > this.#maxPending / 4) return false;
    this.write(line).catch(() => {});
    return true;
  }
}

function gone(cause: Error): GauntletError {
  return new GauntletError("unavailable", "the other side is gone", { cause });
}
