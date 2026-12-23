import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { linkSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { GauntletError, messageOf } from "../base/errors.ts";
import { canonicalJson, isRecord } from "../base/json.ts";
import { hasCode } from "./fs.ts";

export const LOCK_FILE = "lock";
const PS_TIMEOUT_MS = 2000;

// Who holds a lock. A pid alone is not enough: pids are used again, and in a
// container the next process is pid 1 like the one before it. The start time
// tells two processes with one pid apart.
export type LockOwner = {
  readonly pid: number;
  readonly host: string;
  // Empty when the system does not say.
  readonly started: string;
  readonly token: string;
};

export type Lock = {
  // The dead owner whose lock this one replaced.
  readonly replaced: LockOwner | undefined;
  release(): void;
};

export function acquireLock(dir: string): Lock {
  return acquire(path.join(dir, LOCK_FILE));
}

// The live process that holds the directory, if there is one.
export function lockHolder(dir: string): LockOwner | undefined {
  const owner = readOwner(path.join(dir, LOCK_FILE));
  return owner !== undefined && owner !== "unreadable" && isLive(owner)
    ? owner
    : undefined;
}

function acquire(file: string): Lock {
  const own: LockOwner = {
    pid: process.pid,
    host: os.hostname(),
    started: ownStart(),
    token: randomBytes(16).toString("hex"),
  };
  if (claim(file, own)) return held(file, own, undefined);
  const owner = readOwner(file);
  // Released between the two calls. Once more, and then it is contention.
  if (owner === undefined) {
    if (claim(file, own)) return held(file, own, undefined);
    throw new GauntletError("conflict", `${file} is taken by another process`);
  }
  if (owner === "unreadable") {
    throw new GauntletError(
      "conflict",
      `${file} is not a lock this version wrote. Remove it if no process has the journal open`,
    );
  }
  if (isLive(owner)) throw contention(file, owner);

  // Two processes can find the same dead owner. If both removed the file, the
  // second would remove the lock the first had just taken. So the right to
  // remove this owner's lock is itself a lock, named after its token, which
  // is never used again.
  const guard = acquire(`${file}.${owner.token}`);
  try {
    const again = readOwner(file);
    if (typeof again === "object" && again.token !== owner.token) {
      throw contention(file, again);
    }
    if (again !== undefined) unlinkSync(file);
    if (!claim(file, own)) {
      throw new GauntletError(
        "conflict",
        `${file} is taken by another process`,
      );
    }
  } finally {
    guard.release();
  }
  return held(file, own, owner);
}

function contention(file: string, owner: LockOwner): GauntletError {
  return new GauntletError(
    "conflict",
    `process ${owner.pid} on ${owner.host} has the journal open for writing. Its lock is ${file}`,
    { details: { pid: owner.pid, host: owner.host } },
  );
}

// link() makes the name and the content appear at once. A file created and
// then written could be read empty by the next process, or left empty.
function claim(file: string, own: LockOwner): boolean {
  const draft = `${file}.${own.token}.tmp`;
  writeFileSync(draft, canonicalJson(own), { flag: "wx", mode: 0o600 });
  try {
    linkSync(draft, file);
    return true;
  } catch (error) {
    if (hasCode(error, "EEXIST")) return false;
    throw new GauntletError(
      "unavailable",
      `cannot lock ${file}: ${messageOf(error)}`,
      { cause: error, retryable: false },
    );
  } finally {
    unlinkSync(draft);
  }
}

function held(
  file: string,
  own: LockOwner,
  replaced: LockOwner | undefined,
): Lock {
  return {
    replaced,
    release() {
      const owner = readOwner(file);
      // Someone removed the lock by hand and another process has it now.
      if (typeof owner !== "object" || owner.token !== own.token) return;
      unlinkSync(file);
    },
  };
}

function readOwner(file: string): LockOwner | "unreadable" | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return "unreadable";
  }
  if (!isRecord(value)) return "unreadable";
  const { pid, host, started, token } = value;
  if (
    !Number.isSafeInteger(pid) ||
    (pid as number) <= 0 ||
    typeof host !== "string" ||
    typeof started !== "string" ||
    typeof token !== "string" ||
    !/^[0-9a-f]{32}$/.test(token)
  ) {
    return "unreadable";
  }
  return { pid: pid as number, host, started, token };
}

// When in doubt the owner is alive. A lock that is kept for no reason costs a
// message. One that is broken for no reason costs the journal.
function isLive(owner: LockOwner): boolean {
  if (owner.host !== os.hostname()) return true;
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    return !hasCode(error, "ESRCH");
  }
  const started = startOf(owner.pid);
  return started === "" || owner.started === "" || started === owner.started;
}

let ownStartTime: string | undefined;

function ownStart(): string {
  ownStartTime ??= startOf(process.pid);
  return ownStartTime;
}

// Only ever compared with another answer of the same function.
function startOf(pid: number): string {
  try {
    if (process.platform === "linux") {
      const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8");
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // The name in the second field can hold spaces and brackets. Field 22,
      // the start time, is the 20th after the last bracket.
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return `${boot.trim()}/${fields[19] ?? ""}`;
    }
    if (process.platform === "win32") return "";
    return execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      env: { LC_ALL: "C", TZ: "UTC" },
      stdio: ["ignore", "pipe", "ignore"],
      timeout: PS_TIMEOUT_MS,
    }).trim();
  } catch {
    return "";
  }
}
