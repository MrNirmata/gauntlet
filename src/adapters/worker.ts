import { spawn } from "node:child_process";
import { track } from "../cleanup.ts";
import type { RunOutput } from "../types.ts";

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export type WorkerJob = {
  command: string;
  args: readonly string[];
  input: string;
  cwd?: string;
  // The whole environment of the child. Omit it to pass on this process's.
  env?: Readonly<Record<string, string>>;
  timeoutMs: number | undefined;
  label: string;
  parse(stdout: string): RunOutput;
};

// Setup before the child can spend the whole limit. What is left is what
// the child gets. Zero means the limit is already gone, so do not start it.
export function timeLeft(
  timeoutMs: number | undefined,
  started: number,
): number | undefined {
  if (timeoutMs === undefined) return undefined;
  return Math.max(0, timeoutMs - (Date.now() - started));
}

// spawnSync would block the runner, so --timeout could not fire, and the
// signal it sends does not reach a process the worker started. The child
// leads a process group. The group is killed at the limit and on interrupt.
// --exec and the scan each kill a process group of their own; those helpers
// take the ChildProcess for a shell session and are not this pid.
export function runWorker(job: WorkerJob): Promise<RunOutput> {
  const { command, args, input, cwd, env, timeoutMs, label, parse } = job;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      ...(cwd === undefined ? {} : { cwd }),
      ...(env === undefined ? {} : { env: { ...env } }),
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdoutStream = child.stdout;
    const stderrStream = child.stderr;
    const stdin = child.stdin;
    if (stdoutStream === null || stderrStream === null || stdin === null) {
      killGroup(child.pid);
      reject(new Error(`${label} worker failed`));
      return;
    }
    const untrack = track(() => killGroup(child.pid));
    let settled = false;
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timer: NodeJS.Timeout | undefined;
    const release = (): void => {
      settled = true;
      untrack();
      clearTimeout(timer);
      stdoutStream.destroy();
      stderrStream.destroy();
      stdin.destroy();
    };
    const fail = (error: Error): void => {
      if (settled) return;
      release();
      reject(error);
    };
    const succeed = (output: RunOutput): void => {
      if (settled) return;
      release();
      resolve(output);
    };
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        killGroup(child.pid);
        fail(new Error(`adapter timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    }
    stdoutStream.setEncoding("utf8");
    stderrStream.setEncoding("utf8");
    stdoutStream.on("data", (chunk: string) => {
      stdout += chunk;
      stdoutBytes += Buffer.byteLength(chunk);
      if (stdoutBytes <= MAX_OUTPUT_BYTES) return;
      killGroup(child.pid);
      fail(bufferError("stdout"));
    });
    stderrStream.on("data", (chunk: string) => {
      stderr += chunk;
      stderrBytes += Buffer.byteLength(chunk);
      if (stderrBytes <= MAX_OUTPUT_BYTES) return;
      killGroup(child.pid);
      fail(bufferError("stderr"));
    });
    stdin.on("error", () => {
      // The process closed stdin. close reports the exit status.
    });
    child.on("error", (error) => {
      killGroup(child.pid);
      fail(error);
    });
    child.on("close", (status) => {
      killGroup(child.pid);
      if (status !== 0) {
        const detail = (stderr || stdout || `${label} worker failed`).split(
          "\n",
        )[0];
        fail(
          new Error(
            detail !== undefined && detail.length > 0
              ? detail
              : `${label} worker failed`,
          ),
        );
        return;
      }
      try {
        succeed(parse(stdout));
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
    stdin.end(input);
  });
}

function bufferError(stream: string): Error {
  return Object.assign(new Error(`${stream} maxBuffer length exceeded`), {
    code: "ENOBUFS",
  });
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined || pid <= 1 || pid === process.pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }
}
