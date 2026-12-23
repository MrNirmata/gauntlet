import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { link, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { type Clock, systemClock } from "./clock.ts";
import { GauntletError } from "./errors.ts";
import { isRecord } from "./json.ts";

export type WriteOptions = {
  // The permissions of the file. Without it a file that is replaced keeps
  // those it had, and a new one can be read by its owner only.
  readonly mode?: number;
};

const PRIVATE = 0o600;

// After a crash at any point the path holds the old content or the new, in
// full. When this returns, the new content is on the disk. A crash can leave
// a file named .<name>.<random>.tmp beside it. When the path is a symlink,
// the link is replaced and not what it points to.
export async function atomicWriteFile(
  path: string,
  data: string | Uint8Array,
  options: WriteOptions = {},
): Promise<void> {
  const mode = options.mode ?? (await modeOf(path)) ?? PRIVATE;
  const temp = await writeTemp(path, data, mode);
  try {
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
  await syncDirectory(dirname(path));
}

async function modeOf(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).mode & 0o777;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  }
}

// In the same directory, since a rename to another file system is a copy.
async function writeTemp(
  path: string,
  data: string | Uint8Array,
  mode: number,
): Promise<string> {
  const suffix = randomBytes(8).toString("hex");
  const temp = join(dirname(path), `.${basename(path)}.${suffix}.tmp`);
  // "wx" does not follow a link that someone put there.
  const file = await open(temp, "wx", PRIVATE);
  try {
    try {
      await file.writeFile(data);
      // The mode given to open is cut by the umask.
      await file.chmod(mode);
      await file.sync();
    } finally {
      await file.close();
    }
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
  return temp;
}

// The new name is in the directory, and the directory has to reach the disk
// as well.
async function syncDirectory(path: string): Promise<void> {
  // Windows cannot open a directory, and has no such step.
  if (process.platform === "win32") return;
  const directory = await open(path, "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

export type FileLock = {
  readonly path: string;
  // Safe to call twice.
  release(): Promise<void>;
};

type Owner = {
  readonly pid: number;
  // When the process started, as the system tells it. A process id is used
  // again after its process has ended, and this tells the two apart.
  readonly processStart: string | null;
  readonly host: string;
  readonly token: string;
  readonly lockedAt: string;
};

// Takes the lock or throws "conflict" at once. A lock whose owner has ended is
// taken over. The owner counts as alive whenever that cannot be told: the
// file is unreadable, it names another host, or the system does not say when
// a process started.
export async function lockFile(
  path: string,
  clock: Clock = systemClock,
): Promise<FileLock> {
  const owner: Owner = {
    pid: process.pid,
    processStart: await processStart(process.pid),
    host: hostname(),
    token: randomBytes(16).toString("hex"),
    lockedAt: new Date(clock.now()).toISOString(),
  };
  const temp = await writeTemp(path, `${JSON.stringify(owner)}\n`, 0o644);
  try {
    if (!(await claim(temp, path))) await takeOver(temp, path);
  } finally {
    await unlink(temp);
  }
  return { path, release: () => release(path, owner.token) };
}

// A link appears with its content, or not at all because the name is taken.
// A file opened with "wx" is empty for a moment, and a reader in that moment
// sees a lock without an owner.
async function claim(temp: string, path: string): Promise<boolean> {
  try {
    await link(temp, path);
    return true;
  } catch (error) {
    if (hasCode(error, "EEXIST")) return false;
    throw error;
  }
}

// Two processes can find the same lock stale. If each removed it, the second
// would remove the lock the first had just made. Only the holder of
// <path>.takeover removes a stale lock, and it looks again first.
async function takeOver(temp: string, path: string): Promise<void> {
  await findStale(path);
  const guard = `${path}.takeover`;
  if (!(await claim(temp, guard))) {
    throw new GauntletError(
      "conflict",
      `${path} is being taken over. If nothing is running, remove ${guard}`,
    );
  }
  try {
    const stale = await findStale(path);
    // The owner may have released the lock and ended after it was read, and
    // another process may have the lock by now. Once the owner is known to be
    // dead, a file that still has its token can only be removed here.
    if (stale !== undefined) {
      const owner = await readOwner(path);
      if (typeof owner === "object" && owner.token === stale) {
        await unlink(path);
      }
    }
    if (!(await claim(temp, path))) await refuse(path);
  } finally {
    await unlink(guard);
  }
}

// The token of a lock whose owner has ended, or undefined when there is no
// lock. Throws when the lock is held.
async function findStale(path: string): Promise<string | undefined> {
  const owner = await readOwner(path);
  if (owner === "absent") return undefined;
  if (owner === "unreadable" || (await isAlive(owner))) return refuse(path);
  return owner.token;
}

async function refuse(path: string): Promise<never> {
  const owner = await readOwner(path);
  const known = typeof owner === "object";
  throw new GauntletError(
    "conflict",
    known
      ? `${path} is held by process ${owner.pid} on ${owner.host} since ${owner.lockedAt}`
      : `${path} is held by a process that cannot be told`,
    { details: known ? { pid: owner.pid, host: owner.host } : {} },
  );
}

async function release(path: string, token: string): Promise<void> {
  const owner = await readOwner(path);
  // Someone removed the lock by hand, and another process may have it now.
  if (typeof owner !== "object" || owner.token !== token) return;
  await unlink(path);
}

async function readOwner(
  path: string,
): Promise<Owner | "absent" | "unreadable"> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    return hasCode(error, "ENOENT") ? "absent" : "unreadable";
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return "unreadable";
  }
  if (!isRecord(value)) return "unreadable";
  const { pid, processStart, host, token, lockedAt } = value;
  if (
    typeof pid !== "number" ||
    !Number.isInteger(pid) ||
    pid <= 0 ||
    !(processStart === null || typeof processStart === "string") ||
    typeof host !== "string" ||
    typeof token !== "string" ||
    typeof lockedAt !== "string"
  ) {
    return "unreadable";
  }
  return { pid, processStart, host, token, lockedAt };
}

async function isAlive(owner: Owner): Promise<boolean> {
  if (owner.host !== hostname()) return true;
  try {
    // Signal 0 asks whether the process is there and sends nothing.
    process.kill(owner.pid, 0);
  } catch (error) {
    // EPERM is a process of another user.
    if (hasCode(error, "ESRCH")) return false;
  }
  if (owner.processStart === null) return true;
  const start = await processStart(owner.pid);
  return start === null || start === owner.processStart;
}

const run = promisify(execFile);

async function processStart(pid: number): Promise<string | null> {
  try {
    if (process.platform === "linux") {
      const [boot, line] = await Promise.all([
        readFile("/proc/sys/kernel/random/boot_id", "utf8"),
        readFile(`/proc/${pid}/stat`, "utf8"),
      ]);
      // The name of the program is in parentheses and can hold spaces and
      // parentheses itself. The start is the twentieth field after it, in
      // ticks since boot.
      const ticks = line.slice(line.lastIndexOf(")") + 2).split(" ")[19];
      return ticks === undefined ? null : `${boot.trim()}/${ticks}`;
    }
    const { stdout } = await run("ps", ["-o", "lstart=", "-p", String(pid)], {
      env: { PATH: "/bin:/usr/bin", LC_ALL: "C", TZ: "UTC" },
      timeout: 5000,
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
