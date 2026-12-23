import { constants } from "node:fs";
import {
  type FileHandle,
  mkdir,
  open,
  readdir,
  rename,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import { GauntletError, isGauntletError, messageOf } from "../base/errors.ts";
import { isRecord } from "../base/json.ts";

// What the journal asks of a file system, and nothing more. The tests put one
// here that runs out of space, writes half of what it is given, and fails to
// sync.
export type JournalFile = {
  read(target: Uint8Array, position: number): Promise<number>;
  // Returns how much was written, which can be less than it was given.
  write(source: Uint8Array, position: number): Promise<number>;
  truncate(size: number): Promise<void>;
  sync(): Promise<void>;
  size(): Promise<number>;
  close(): Promise<void>;
};

// create fails when the file exists.
export type OpenMode = "read" | "update" | "create";

export type JournalFs = {
  open(file: string, mode: OpenMode): Promise<JournalFile>;
  list(dir: string): Promise<readonly string[]>;
  mkdir(dir: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(file: string): Promise<void>;
  // Makes the names in a directory durable. A synced file whose name is not
  // is lost with the name.
  syncDir(dir: string): Promise<void>;
};

const FLAGS: Readonly<Record<OpenMode, number>> = {
  read: constants.O_RDONLY,
  update: constants.O_RDWR,
  create: constants.O_RDWR | constants.O_CREAT | constants.O_EXCL,
};

function wrap(handle: FileHandle): JournalFile {
  return {
    read: async (target, position) =>
      (await handle.read(target, 0, target.length, position)).bytesRead,
    write: async (source, position) =>
      (await handle.write(source, 0, source.length, position)).bytesWritten,
    truncate: (size) => handle.truncate(size),
    // libuv asks macOS for F_FULLFSYNC, which waits for the drive.
    sync: () => handle.sync(),
    size: async () => (await handle.stat()).size,
    close: () => handle.close(),
  };
}

// A journal holds what agents were told and what they did. Only its owner
// can read it.
export const nodeFs: JournalFs = {
  open: async (file, mode) => wrap(await open(file, FLAGS[mode], 0o600)),
  list: (dir) => readdir(dir),
  mkdir: async (dir) => {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  },
  rename,
  remove: unlink,
  syncDir: async (dir) => {
    let handle: FileHandle;
    try {
      handle = await open(dir, constants.O_RDONLY);
    } catch (error) {
      // Windows does not open directories. It has nothing to sync there.
      if (hasCode(error, "EISDIR", "EPERM")) return;
      throw error;
    }
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
};

export function hasCode(error: unknown, ...codes: readonly string[]): boolean {
  return (
    isRecord(error) &&
    typeof error.code === "string" &&
    codes.includes(error.code)
  );
}

// A full disk is the one failure that leaves the file as it was, once what
// was half written is cut off again. Any other failed write or sync says
// nothing about what is on the disk, so it is not to be retried.
export function ioError(action: string, error: unknown): GauntletError {
  if (isGauntletError(error)) return error;
  return new GauntletError("unavailable", `${action}: ${messageOf(error)}`, {
    cause: error,
    retryable: hasCode(error, "ENOSPC", "EDQUOT"),
  });
}

export async function writeAll(
  file: JournalFile,
  bytes: Uint8Array,
  position: number,
): Promise<void> {
  let done = 0;
  while (done < bytes.length) {
    const count = await file.write(bytes.subarray(done), position + done);
    if (count <= 0) {
      throw new GauntletError("unavailable", "the disk took no bytes", {
        retryable: false,
      });
    }
    done += count;
  }
}

export async function readAt(
  file: JournalFile,
  from: number,
  to: number,
): Promise<Buffer> {
  const bytes = Buffer.allocUnsafe(Math.max(0, to - from));
  let done = 0;
  while (done < bytes.length) {
    const count = await file.read(bytes.subarray(done), from + done);
    if (count === 0) break;
    done += count;
  }
  return bytes.subarray(0, done);
}

export async function withFile<T>(
  fs: JournalFs,
  file: string,
  mode: OpenMode,
  task: (file: JournalFile) => Promise<T>,
): Promise<T> {
  const opened = await fs.open(file, mode);
  try {
    return await task(opened);
  } finally {
    await opened.close();
  }
}

export async function readWhole(
  fs: JournalFs,
  file: string,
): Promise<Buffer | undefined> {
  try {
    return await withFile(fs, file, "read", async (opened) =>
      readAt(opened, 0, await opened.size()),
    );
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  }
}

export const TEMPORARY = ".tmp";

// The name appears with all of the content behind it, or it does not appear.
export async function writeAtomic(
  fs: JournalFs,
  file: string,
  bytes: Uint8Array,
): Promise<void> {
  const temporary = file + TEMPORARY;
  await removeIfThere(fs, temporary);
  try {
    await withFile(fs, temporary, "create", async (opened) => {
      await writeAll(opened, bytes, 0);
      await opened.sync();
    });
    await fs.rename(temporary, file);
  } catch (error) {
    await removeIfThere(fs, temporary).catch(() => {});
    throw error;
  }
  await fs.syncDir(path.dirname(file));
}

export async function removeIfThere(
  fs: JournalFs,
  file: string,
): Promise<boolean> {
  try {
    await fs.remove(file);
    return true;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return false;
    throw error;
  }
}

// The end of a file that only grows. After a failed append the file is either
// exactly what it was before, or `failure` is set and nothing more is
// written to it.
export class AppendFile {
  readonly #file: JournalFile;
  readonly #name: string;
  #end: number;
  #synced: number;
  #failure: GauntletError | undefined;

  // `end` is on disk already.
  constructor(file: JournalFile, name: string, end: number) {
    this.#file = file;
    this.#name = name;
    this.#end = end;
    this.#synced = end;
  }

  get end(): number {
    return this.#end;
  }

  get synced(): number {
    return this.#synced;
  }

  get failure(): GauntletError | undefined {
    return this.#failure;
  }

  async append(bytes: Uint8Array): Promise<void> {
    if (this.#failure) throw this.#failure;
    try {
      await writeAll(this.#file, bytes, this.#end);
    } catch (caught) {
      const error = ioError(`cannot write ${this.#name}`, caught);
      if (!error.retryable) throw this.#fail(error);
      try {
        // Synced, or a crash could bring the half back under the next frame.
        await this.#file.truncate(this.#end);
        await this.#file.sync();
      } catch (again) {
        throw this.#fail(
          new GauntletError(
            "unavailable",
            `cannot undo a failed write to ${this.#name}: ${messageOf(again)}`,
            { cause: again, retryable: false },
          ),
        );
      }
      this.#synced = this.#end;
      throw error;
    }
    this.#end += bytes.length;
  }

  // The kernel may drop the pages it failed to write and report success the
  // next time. So one failed sync is final, even for a full disk.
  async sync(): Promise<void> {
    if (this.#failure) throw this.#failure;
    if (this.#synced === this.#end) return;
    try {
      await this.#file.sync();
    } catch (error) {
      throw this.#fail(
        new GauntletError(
          "unavailable",
          `cannot sync ${this.#name}: ${messageOf(error)}`,
          { cause: error, retryable: false },
        ),
      );
    }
    this.#synced = this.#end;
  }

  close(): Promise<void> {
    return this.#file.close();
  }

  #fail(error: GauntletError): GauntletError {
    this.#failure = error;
    return error;
  }
}
