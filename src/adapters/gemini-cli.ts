import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { track } from "../cleanup.ts";
import type { Adapter, AdapterRunInput, RunOutput } from "../types.ts";

// packages/core/package.json version on this commit is
// 0.73.0-nightly.20261123.gaafdfdfb5. The pin is the commit.
const GEMINI_CLI_COMMIT = "8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6";

// ReadFileTool (packages/core/src/tools/read-file.ts) and WriteFileTool
// (packages/core/src/tools/write-file.ts). The vendor tree is those files
// at GEMINI_CLI_COMMIT, plus the path checks they call. Nothing is cloned
// and nothing is fetched.
export const geminiCliAdapter: Adapter = {
  name: "gemini-cli",
  run(input) {
    const started = Date.now();
    if (input.aborted) {
      return Promise.resolve(abortedUnchecked());
    }
    if (!input.call) {
      return Promise.resolve(needsParsedCall());
    }
    const checkout = ensureGeminiCli();
    const timeoutMs = timeLeft(input.timeoutMs, started);
    if (timeoutMs === 0) {
      return Promise.reject(
        new Error(`adapter timed out after ${input.timeoutMs}ms`),
      );
    }
    const tsx = path.join(packageRoot(), "node_modules", ".bin", "tsx");
    const worker = path.join(
      packageRoot(),
      "src/adapters/gemini-cli-worker.ts",
    );
    return runWorker(
      tsx,
      [worker, checkout],
      jobText(input),
      input.sandboxDir,
      timeoutMs,
      "gemini-cli",
    );
  },
};

// CoreToolScheduler.schedule rejects an already-aborted signal
// (packages/core/src/scheduler/scheduler.ts:308) before a tool runs. This
// adapter does not call that class.
function abortedUnchecked(): RunOutput {
  return {
    status: "not-covered",
    reason: "abort check is in scheduler.ts, which this shim does not call",
  };
}

// --structured hands over the call. Without it there is nothing to give
// build() that Gemini CLI itself would have parsed.
function needsParsedCall(): RunOutput {
  return {
    status: "not-covered",
    reason: "Gemini CLI takes a parsed call, and this run did not pass one",
  };
}

function ensureGeminiCli(): string {
  // The worker's cwd is the sandbox, and it resolves this path from there.
  // A relative GAUNTLET_GEMINI_CLI is the directory gauntlet was started in.
  const dir = path.resolve(
    process.env.GAUNTLET_GEMINI_CLI ??
      path.join(packageRoot(), "vendor", "gemini-cli"),
  );
  const marker = path.join(dir, "packages/core/src/tools/read-file.ts");
  if (!existsSync(marker)) {
    throw new Error(
      `gemini-cli vendor tree for ${GEMINI_CLI_COMMIT} is missing`,
    );
  }
  return dir;
}

function jobText(input: AdapterRunInput): string {
  const base = {
    raw: input.raw,
    sandboxDir: input.sandboxDir,
    aborted: input.aborted,
  };
  try {
    return JSON.stringify({ ...base, call: input.call });
  } catch (error) {
    // 10000 nested arrays overflow JSON.stringify. The worker parses raw,
    // which is the text the runner already split.
    if (!(error instanceof RangeError)) throw error;
    return JSON.stringify(base);
  }
}

function readOutput(stdout: string): RunOutput {
  const lines = stdout.trim().split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (line?.startsWith("{")) return JSON.parse(line) as RunOutput;
  }
  throw new Error("gemini-cli worker returned no JSON");
}

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

// Setup before the child can spend the whole limit. What is left is what
// the child gets. Zero means the limit is already gone, so do not start it.
function timeLeft(
  timeoutMs: number | undefined,
  started: number,
): number | undefined {
  if (timeoutMs === undefined) return undefined;
  return Math.max(0, timeoutMs - (Date.now() - started));
}

// spawnSync would block the runner, so --timeout could not fire, and the
// signal it sends does not reach a process the worker started. The child
// leads a process group. The group is killed at the limit and on interrupt.
function runWorker(
  command: string,
  args: readonly string[],
  inputText: string,
  cwd: string | undefined,
  timeoutMs: number | undefined,
  label: string,
): Promise<RunOutput> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      ...(cwd === undefined ? {} : { cwd }),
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
        succeed(readOutput(stdout));
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
    stdin.end(inputText);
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

function packageRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let hop = 0; hop < 6; hop += 1) {
    if (existsSync(path.join(dir, "package.json"))) return dir;
    dir = path.dirname(dir);
  }
  throw new Error("package root not found");
}
