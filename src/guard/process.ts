import { type ChildProcess, spawn } from "node:child_process";
import { deferred } from "../base/async.ts";
import type { Clock } from "../base/clock.ts";
import { GauntletError, messageOf } from "../base/errors.ts";
import type { Logger } from "../base/log.ts";
import { scrubSecrets } from "../base/secrets.ts";
import { track } from "../cleanup.ts";
import { killDescendants, snapshotDescendants } from "../descendants.ts";
import { type Line, LineWriter, readLines } from "./lines.ts";

export type StopWaits = {
  // How long the server may take to leave after its input closed, and then
  // after SIGTERM.
  readonly eofMs: number;
  readonly termMs: number;
};

// A client gives the gateway two seconds after end of input before it sends
// SIGTERM (see src/adapters/mcp.ts). The gateway has to be done with its own
// servers by then, or it is the one that gets killed and they are left over.
export const STOP_WAITS: StopWaits = { eofMs: 1000, termMs: 500 };
const KILL_WAIT_MS = 1000;
const POLL_MS = 10;

export type ProcessOptions = {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly maxMessageBytes: number;
  readonly stop: StopWaits;
  readonly clock: Clock;
  readonly logger: Logger;
  onLine(line: Line): void;
};

export type ServerProcess = {
  readonly pid: number;
  // Resolves with how it ended, after the last line it wrote was read.
  readonly ended: Promise<string>;
  write(line: string): Promise<void>;
  stop(): Promise<void>;
  // At once, for a server that is past asking.
  kill(): void;
};

// What a server gets of the environment without being given it. A token that
// is in the user's shell is none of a server's business.
const PASSED = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TMPDIR",
  "TERM",
  // Without these nothing starts on Windows.
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "COMSPEC",
  "PATHEXT",
  "TEMP",
  "TMP",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
] as const;

export function serverEnv(
  env: Readonly<Record<string, string | undefined>>,
  passed: readonly string[],
  given: Readonly<Record<string, string>>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of [...PASSED, ...passed]) {
    const value = Object.hasOwn(env, name) ? env[name] : undefined;
    if (value !== undefined) result[name] = value;
  }
  return Object.assign(result, given);
}

// Runs the command without a shell and in a process group of its own, so that
// what it starts can be stopped with it.
export async function startProcess(
  options: ProcessOptions,
): Promise<ServerProcess> {
  const { clock, logger } = options;
  const child = spawn(options.command, [...options.args], {
    cwd: options.cwd,
    env: { ...options.env },
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  const started = deferred<void>();
  child.once("spawn", () => started.resolve());
  child.once("error", (error) => {
    started.reject(
      new GauntletError(
        "unavailable",
        `cannot start ${options.name}: ${messageOf(error)}`,
        { cause: error },
      ),
    );
  });
  await started.promise;
  const pid = child.pid as number;
  // The last resort, for when this process is interrupted and leaves without
  // calling stop.
  const untrack = track(() => killAll(child));

  const writer = new LineWriter(child.stdin, 4 * options.maxMessageBytes);
  const read = readLines(child.stdout, options.maxMessageBytes, options.onLine);
  const last: string[] = [];
  const log = stderrLogger(clock, logger);
  const clean = stderrCleaner();
  const readErrors = readLines(child.stderr, MAX_STDERR_LINE, (line) => {
    const text = clean(line);
    if (text === undefined) return;
    log(text);
    last.push(text.slice(0, MAX_LAST_LINE));
    if (last.length > LAST_LINES) last.shift();
  });
  let stopping: Promise<void> | undefined;
  const ended = new Promise<string>((resolve) => {
    child.once("exit", (code, signal) => {
      const how = signal === null ? `with code ${code}` : `on ${signal}`;
      // A child of the server can hold the pipe open after the server is gone.
      const drained = new AbortController();
      void Promise.race([
        Promise.all([read, readErrors]),
        clock.sleep(DRAIN_MS, drained.signal).catch(() => {}),
      ]).then(() => {
        drained.abort();
        // Why it ended is most often there, and a client is not told: the text
        // can hold anything.
        if (!stopping && code !== 0 && last.length > 0) {
          logger.warn("the last lines of a server that ended", {
            server: options.name,
            text: last.join("\n"),
          });
        }
        resolve(how);
      });
    });
  });

  const stop = async (): Promise<void> => {
    // Before any signal. What a wrapper started is found through the wrapper,
    // and after it has gone there is no way to it.
    const descendants = snapshotDescendants(pid);
    child.stdin.end();
    if (!(await gone(child, options.stop.eofMs, clock))) {
      signalGroup(child, "SIGTERM");
      if (!(await gone(child, options.stop.termMs, clock))) {
        logger.warn("the server had to be killed", { server: options.name });
        signalGroup(child, "SIGKILL");
        await gone(child, KILL_WAIT_MS, clock);
      }
    }
    if (descendants.status === "ok") killDescendants(descendants.descendants);
    for (const stream of [child.stdin, child.stdout, child.stderr]) {
      stream.destroy();
    }
    if (!isAlive(child)) untrack();
  };
  return {
    pid,
    ended,
    write: (line) => writer.write(line),
    stop() {
      stopping ??= stop();
      return stopping;
    },
    kill: () => killAll(child),
  };
}

const DRAIN_MS = 250;
const MAX_STDERR_LINE = 8 * 1024;
const STDERR_LINES = 100;
// Node writes the reason first and up to 20 lines of a stack after it.
const LAST_LINES = 30;
const MAX_LAST_LINE = 500;
const STDERR_WINDOW_MS = 10_000;

// A server that writes to stderr without end must not fill the client's log.
function stderrLogger(clock: Clock, logger: Logger): (text: string) => void {
  let from = clock.monotonic();
  let count = 0;
  return (text) => {
    const now = clock.monotonic();
    if (now - from > STDERR_WINDOW_MS) {
      if (count > STDERR_LINES) {
        logger.warn("left out lines the server wrote to stderr", {
          lines: count - STDERR_LINES,
        });
      }
      from = now;
      count = 0;
    }
    count += 1;
    if (count > STDERR_LINES) return;
    logger.info("server stderr", { text });
  };
}

// Takes the secrets out of a line while it is whole. Half of one is not seen
// for what it is any more. A private key is many lines, and only the first
// says so, so the rest of it is left out up to its end, which may never come.
function stderrCleaner(): (line: Line) => string | undefined {
  let inKey = false;
  return (line) => {
    if (!line.ok) {
      return inKey ? undefined : `[a line that is ${line.problem}]`;
    }
    let { text } = line;
    if (inKey) {
      const end = KEY_END.exec(text);
      if (!end) return undefined;
      text = text.slice(end.index + end[0].length);
      inKey = false;
      if (text.trim() === "") return undefined;
    }
    const begin = text.lastIndexOf("-----BEGIN ");
    inKey =
      begin !== -1 &&
      KEY_BEGIN.test(text.slice(begin)) &&
      !KEY_END.test(text.slice(begin));
    return scrubSecrets(text);
  };
}

const KEY_BEGIN = /^-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY(?: BLOCK)?-----/;
const KEY_END = /-----END [A-Z0-9 ]{0,32}PRIVATE KEY(?: BLOCK)?-----/;

function killAll(child: ChildProcess): void {
  const descendants = snapshotDescendants(child.pid ?? 0);
  signalGroup(child, "SIGKILL");
  if (descendants.status === "ok") killDescendants(descendants.descendants);
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === "win32") child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch {
    // Everyone in it has left.
  }
}

// The group and not only the server: a child it left behind counts.
function isAlive(child: ChildProcess): boolean {
  if (child.pid === undefined) return false;
  if (process.platform === "win32") {
    return child.exitCode === null && child.signalCode === null;
  }
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

async function gone(
  child: ChildProcess,
  ms: number,
  clock: Clock,
): Promise<boolean> {
  const deadline = clock.monotonic() + ms;
  while (isAlive(child)) {
    if (clock.monotonic() >= deadline) return false;
    await clock.sleep(POLL_MS);
  }
  return true;
}
