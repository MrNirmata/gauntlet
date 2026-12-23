import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { isGauntletError } from "../../src/base/errors.ts";
import type { Logger } from "../../src/base/log.ts";
import type { Prng } from "../../src/base/prng.ts";
import { openFileJournal } from "../../src/journal/file.ts";
import { type JournalFs, nodeFs } from "../../src/journal/fs.ts";
import type {
  FileJournal,
  FileJournalOptions,
} from "../../src/journal/settings.ts";
import type {
  AppendInput,
  Journal,
  JournalRecord,
  ReadOptions,
} from "../../src/journal/types.ts";

const made: string[] = [];

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true });
});

export function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gauntlet-journal-"));
  made.push(dir);
  return dir;
}

export const silent: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  with: () => silent,
};

export function open(
  dir: string,
  options: FileJournalOptions = {},
): Promise<FileJournal> {
  return openFileJournal(dir, {
    clock: new VirtualClock(1_000),
    logger: silent,
    id: "test",
    ...options,
  });
}

export function input(
  stream: string,
  data: AppendInput["data"],
  key?: string,
): AppendInput {
  return { stream, type: "note", data, ...(key === undefined ? {} : { key }) };
}

export async function all(
  journal: Journal,
  options?: ReadOptions,
): Promise<JournalRecord[]> {
  const records: JournalRecord[] = [];
  for await (const record of journal.read(options)) records.push(record);
  return records;
}

// The code a promise is rejected with, or "resolved".
export async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "resolved";
  } catch (error) {
    if (isGauntletError(error)) return error.code;
    throw error;
  }
}

export function flip(file: string, at: number, bit: number): void {
  const bytes = readFileSync(file);
  bytes[at] = (bytes[at] as number) ^ (1 << bit);
  writeFileSync(file, bytes);
}

export type Faults = {
  // How many bytes of a write get through before it returns or throws.
  write?(file: string, bytes: Uint8Array): number | Error;
  sync?(file: string): Error | undefined;
  truncate?(file: string): Error | undefined;
};

export function errno(code: string): Error {
  return Object.assign(new Error(code), { code });
}

// The real file system, with a hand on the calls that can fail.
export function faultyFs(faults: Faults): JournalFs {
  return {
    ...nodeFs,
    async open(name, mode) {
      const file = await nodeFs.open(name, mode);
      const base = path.basename(name);
      return {
        ...file,
        async write(source, position) {
          const answer = faults.write?.(base, source) ?? source.length;
          if (typeof answer !== "number") throw answer;
          return file.write(source.subarray(0, answer), position);
        },
        async sync() {
          const error = faults.sync?.(base);
          if (error) throw error;
          await file.sync();
        },
        async truncate(size) {
          const error = faults.truncate?.(base);
          if (error) throw error;
          await file.truncate(size);
        },
      };
    },
  };
}

type Change =
  | { readonly at: number; readonly bytes: Uint8Array }
  | { readonly size: number };

type Disk = {
  cached: Buffer<ArrayBufferLike>;
  durable: Buffer<ArrayBufferLike>;
  // Not synced yet, oldest first.
  changes: Change[];
};

const SECTOR = 512;

function apply(
  content: Buffer<ArrayBufferLike>,
  change: Change,
): Buffer<ArrayBufferLike> {
  if ("size" in change) return Buffer.from(content.subarray(0, change.size));
  const end = change.at + change.bytes.length;
  const next = Buffer.alloc(Math.max(content.length, end));
  content.copy(next);
  next.set(change.bytes, change.at);
  return next;
}

// A disk behind a cache. A power cut keeps what was synced, and of the rest
// any sectors, in any order. A sector that did not make it reads as zeros
// when the file grew over it.
export class PowerCutFs implements JournalFs {
  #files = new Map<string, Disk>();
  // Names as they are after a power cut.
  #durableNames = new Map<string, Disk>();
  #power = Number.POSITIVE_INFINITY;

  // The power goes after this many more writes, syncs, and renames.
  powerFor(steps: number): void {
    this.#power = steps;
  }

  // The next sync fails the way Linux fails it: the error is told once, the
  // cache keeps the bytes and takes them for written, and the disk never
  // gets them.
  failNextSync = false;
  // Asked before each write. A write to a full disk gets half way.
  isFull = (): boolean => false;

  #step(): void {
    if (this.#power <= 0) throw errno("EIO");
    this.#power -= 1;
  }

  async open(name: string, mode: "read" | "update" | "create") {
    let disk = this.#files.get(name);
    if (mode === "create") {
      if (disk) throw errno("EEXIST");
      disk = { cached: Buffer.alloc(0), durable: Buffer.alloc(0), changes: [] };
      this.#files.set(name, disk);
    }
    if (!disk) throw errno("ENOENT");
    const file = disk;
    const change = (item: Change): void => {
      if (this.#power <= 0) throw errno("EIO");
      file.cached = apply(file.cached, item);
      file.changes.push(item);
      this.#power -= 1;
    };
    return {
      read: async (target: Uint8Array, position: number) => {
        const from = file.cached.subarray(position, position + target.length);
        target.set(from);
        return from.length;
      },
      write: async (source: Uint8Array, at: number) => {
        if (this.isFull()) {
          const half = source.subarray(0, source.length >>> 1);
          change({ at, bytes: Uint8Array.from(half) });
          throw errno("ENOSPC");
        }
        change({ at, bytes: Uint8Array.from(source) });
        return source.length;
      },
      truncate: async (size: number) => change({ size }),
      sync: async () => {
        this.#step();
        if (this.failNextSync) {
          this.failNextSync = false;
          file.changes = [];
          throw errno("EIO");
        }
        // Only what changed is written, as a kernel does it.
        file.durable = file.changes.reduce(apply, file.durable);
        file.changes = [];
      },
      size: async () => file.cached.length,
      close: async () => {},
    };
  }

  async list(dir: string) {
    const names = [...this.#files.keys()];
    return names
      .filter((name) => path.dirname(name) === dir)
      .map((name) => path.basename(name));
  }

  async mkdir() {}

  async rename(from: string, to: string) {
    const disk = this.#files.get(from);
    if (!disk) throw errno("ENOENT");
    this.#step();
    this.#files.delete(from);
    this.#files.set(to, disk);
  }

  async remove(name: string) {
    if (!this.#files.delete(name)) throw errno("ENOENT");
  }

  async syncDir(dir: string) {
    this.#step();
    for (const names of [this.#durableNames, this.#files]) {
      for (const name of names.keys()) {
        if (path.dirname(name) !== dir) continue;
        const disk = this.#files.get(name);
        if (disk) this.#durableNames.set(name, disk);
        else this.#durableNames.delete(name);
      }
    }
  }

  // The process died and the machine did not, so the cache is still there. What
  // the dead process has in hand gets nothing through any more.
  restart(): PowerCutFs {
    this.#power = 0;
    const next = new PowerCutFs();
    next.#files = this.#files;
    next.#durableNames = this.#durableNames;
    return next;
  }

  // What the next boot finds.
  cut(prng: Prng): PowerCutFs {
    this.#power = 0;
    const next = new PowerCutFs();
    for (const [name, disk] of this.#durableNames) {
      let content: Buffer<ArrayBufferLike> = Buffer.from(disk.durable);
      for (const change of disk.changes) {
        if ("size" in change) {
          if (prng.chance(0.5)) content = apply(content, change);
          continue;
        }
        const { at, bytes } = change;
        let done = 0;
        while (done < bytes.length) {
          const room = SECTOR - ((at + done) % SECTOR);
          const piece = bytes.subarray(done, done + room);
          if (prng.chance(0.6)) {
            content = apply(content, { at: at + done, bytes: piece });
          }
          done += piece.length;
        }
      }
      const same = { cached: content, durable: content, changes: [] };
      next.#files.set(name, same);
      next.#durableNames.set(name, same);
    }
    return next;
  }
}

// For tests that open a journal a thousand times and cut no power.
export const unsynced: JournalFs = {
  ...nodeFs,
  async open(name, mode) {
    return { ...(await nodeFs.open(name, mode)), sync: async () => {} };
  },
  async syncDir() {},
};
