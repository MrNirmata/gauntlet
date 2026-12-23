import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { GauntletError } from "../base/errors.ts";
import { isRecord, parseJson } from "../base/json.ts";

// The journal of a running desk is locked. This file is the way in for a
// person with a shell: the monitor of the desk looks for it. It can engage the
// switch and nothing else, so whoever can write it can stop the desk and
// cannot start it.
export type KillRequest = { readonly by: string; readonly reason: string };

const MAX_BYTES = 10_000;

export function killFileOf(journalDirectory: string): string {
  return `${journalDirectory.replace(/[/\\]+$/, "")}.kill`;
}

export async function writeKillRequest(
  file: string,
  request: KillRequest,
): Promise<void> {
  const temporary = `${file}.${process.pid}`;
  await writeFile(temporary, `${JSON.stringify(request)}\n`);
  await rename(temporary, file);
}

// Undefined when there is none. A file that cannot be read is a request all
// the same: somebody wanted something, and there is one thing to want here.
export async function readKillRequest(
  file: string,
): Promise<KillRequest | undefined> {
  const unclear = { by: "nobody", reason: `${file} is there and unreadable` };
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    return isMissing(error) ? undefined : unclear;
  }
  try {
    if (text.length > MAX_BYTES) return unclear;
    const value = parseJson(text);
    if (
      isRecord(value) &&
      typeof value.by === "string" &&
      typeof value.reason === "string"
    ) {
      return { by: value.by, reason: value.reason };
    }
  } catch {
    // Falls through to the same answer.
  }
  return unclear;
}

export async function clearKillRequest(file: string): Promise<void> {
  try {
    await rm(file, { force: true });
  } catch (cause) {
    throw new GauntletError("unavailable", `${file} cannot be removed`, {
      cause,
    });
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
