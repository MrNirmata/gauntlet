import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { GauntletError, messageOf } from "../base/errors.ts";

// The few operations a dataset is made of. A test passes its own, which stops
// at a chosen step the way a power cut does.
export type FileOps = {
  mkdir(dir: string): void;
  list(dir: string): readonly string[];
  // Undefined when there is no such file.
  read(file: string, maxBytes: number): Uint8Array | undefined;
  // On disk when it returns, not only in the page cache.
  write(file: string, bytes: Uint8Array): void;
  rename(from: string, to: string): void;
  remove(file: string): void;
  // Makes the renames and removals in a directory durable.
  syncDir(dir: string): void;
};

export const nodeFiles: FileOps = {
  mkdir(dir) {
    mkdirSync(dir, { recursive: true });
  },
  list(dir) {
    return readdirSync(dir);
  },
  read(file, maxBytes) {
    try {
      const { size } = statSync(file);
      if (size > maxBytes) {
        throw new GauntletError(
          "limit-exceeded",
          `${file} is ${size} bytes, more than ${maxBytes}`,
        );
      }
      return readFileSync(file);
    } catch (error) {
      if (codeOf(error) === "ENOENT") return undefined;
      if (error instanceof GauntletError) throw error;
      throw new GauntletError("unavailable", messageOf(error), {
        cause: error,
      });
    }
  },
  write(file, bytes) {
    const handle = openSync(file, "w");
    try {
      writeFileSync(handle, bytes);
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
  },
  rename(from, to) {
    renameSync(from, to);
  },
  remove(file) {
    rmSync(file, { force: true });
  },
  syncDir(dir) {
    // Windows does not open directories.
    if (process.platform === "win32") return;
    const handle = openSync(dir, "r");
    try {
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
  },
};

function codeOf(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : undefined;
}
