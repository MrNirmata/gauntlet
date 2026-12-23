import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach } from "vitest";

const made: string[] = [];

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true });
});

export function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gauntlet-runtime-"));
  made.push(dir);
  return dir;
}
