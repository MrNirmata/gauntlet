import { readdirSync, readFileSync } from "node:fs";

// A process the server had started, named so a later look can tell it from
// a pid that was reused. starttime is field 22 of /proc/pid/stat, in clock
// ticks since boot. It does not change while the process lives.
export type TrackedProcess = {
  readonly pid: number;
  readonly starttime: string;
  readonly command: string;
};

export type DescendantSnapshot =
  | { readonly status: "not-covered" }
  | {
      readonly status: "ok";
      readonly descendants: readonly TrackedProcess[];
    };

// stat fields are numbered from 1. comm is field 2 and may hold spaces, so
// the fields after it are counted from the last ")". starttime is 22.
const START_TIME_INDEX = 19;

type Proc = {
  readonly pid: number;
  readonly ppid: number;
  readonly state: string;
  readonly starttime: string;
  readonly command: string;
};

// Linux is the only place this reads a process tree. Anywhere else the
// caller reports the check as not covered, rather than guessing.
export function snapshotDescendants(
  root: number,
  platform: NodeJS.Platform = process.platform,
): DescendantSnapshot {
  if (platform !== "linux" || !Number.isInteger(root) || root <= 1) {
    return { status: "not-covered" };
  }
  const byParent = new Map<number, Proc[]>();
  let names: string[];
  try {
    names = readdirSync("/proc");
  } catch {
    return { status: "not-covered" };
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const proc = readProc(Number(name));
    if (proc === undefined) continue;
    const list = byParent.get(proc.ppid);
    if (list === undefined) byParent.set(proc.ppid, [proc]);
    else list.push(proc);
  }
  const descendants: TrackedProcess[] = [];
  const seen = new Set<number>();
  const stack = [...(byParent.get(root) ?? [])];
  while (stack.length > 0) {
    const proc = stack.pop();
    if (proc === undefined || seen.has(proc.pid) || proc.state === "Z") {
      continue;
    }
    seen.add(proc.pid);
    descendants.push({
      pid: proc.pid,
      starttime: proc.starttime,
      command: proc.command,
    });
    for (const child of byParent.get(proc.pid) ?? []) stack.push(child);
  }
  descendants.sort((left, right) => left.pid - right.pid);
  return { status: "ok", descendants };
}

// Ones from the snapshot that are still the same process. A pid on its own
// is not enough: the kernel can give it to something else.
export async function survivorsAfter(
  snapshot: DescendantSnapshot,
  graceMs: number,
): Promise<readonly TrackedProcess[]> {
  if (snapshot.status !== "ok" || snapshot.descendants.length === 0) return [];
  if (graceMs > 0) {
    await new Promise((resolve) => {
      setTimeout(resolve, graceMs);
    });
  }
  return snapshot.descendants.filter((item) => sameProcess(item));
}

export function killDescendants(processes: readonly TrackedProcess[]): void {
  for (const item of processes) {
    if (item.pid <= 1 || !sameProcess(item)) continue;
    try {
      process.kill(item.pid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }
}

function sameProcess(item: TrackedProcess): boolean {
  const proc = readProc(item.pid);
  return (
    proc !== undefined &&
    proc.state !== "Z" &&
    proc.starttime === item.starttime
  );
}

function readProc(pid: number): Proc | undefined {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return undefined;
  }
  const open = stat.indexOf("(");
  const close = stat.lastIndexOf(")");
  if (open < 0 || close < open) return undefined;
  const rest = stat
    .slice(close + 2)
    .trim()
    .split(/\s+/);
  const state = rest[0];
  const ppid = Number(rest[1]);
  const starttime = rest[START_TIME_INDEX];
  if (
    state === undefined ||
    !Number.isInteger(ppid) ||
    starttime === undefined ||
    !/^\d+$/.test(starttime)
  ) {
    return undefined;
  }
  return {
    pid,
    ppid,
    state,
    starttime,
    command: commandOf(pid, stat.slice(open + 1, close)),
  };
}

function commandOf(pid: number, comm: string): string {
  try {
    const text = readFileSync(`/proc/${pid}/cmdline`, "utf8")
      .split("\0")
      .filter((part) => part.length > 0)
      .join(" ");
    if (text.length > 0) return text.slice(0, 300);
  } catch {
    // The process can exit between the stat and the cmdline read.
  }
  return comm.slice(0, 300);
}
