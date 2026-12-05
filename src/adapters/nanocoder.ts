import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { track } from "../cleanup.ts";
import type { Adapter, RunOutput } from "../types.ts";

// package.json version on this commit is 1.32.0. npm's 1.32.0 tarball is an
// older gitHead, so the pin is the commit.
const NANOCODER_COMMIT = "31e58cf8f0aa38835f201dc62f71503e3ca76ed5";
const NANOCODER_URL = "https://github.com/Nano-Collective/nanocoder.git";

// parseToolCalls (source/tool-calling/tool-parser.ts) and resolveFilePath
// (source/utils/fs/path-validation.ts). The worker does the byte IO.
export const nanocoder: Adapter = {
  name: "nanocoder",
  run(input) {
    const started = Date.now();
    const checkout = ensureNanocoder();
    const timeoutMs = timeLeft(input.timeoutMs, started);
    if (timeoutMs === 0) {
      return Promise.reject(
        new Error(`adapter timed out after ${input.timeoutMs}ms`),
      );
    }
    const tsx = path.join(packageRoot(), "node_modules", ".bin", "tsx");
    const worker = path.join(packageRoot(), "src/adapters/nanocoder-worker.ts");
    return runWorker(
      tsx,
      ["--tsconfig", path.join(checkout, "tsconfig.json"), worker, checkout],
      JSON.stringify({
        raw: input.raw,
        sandboxDir: input.sandboxDir,
        aborted: input.aborted,
      }),
      undefined,
      timeoutMs,
      "nanocoder",
    );
  },
};

function ensureNanocoder(): string {
  const dir =
    process.env.GAUNTLET_NANOCODER ??
    path.join(packageRoot(), "third_party", "nanocoder");
  if (!existsSync(path.join(dir, ".git"))) {
    mkdirSync(path.dirname(dir), { recursive: true });
    git(["clone", "--filter=blob:none", NANOCODER_URL, dir]);
  }
  const head = git(["rev-parse", "HEAD"], dir).trim();
  if (head === NANOCODER_COMMIT) return dir;
  git(["fetch", "--depth", "1", "origin", NANOCODER_COMMIT], dir);
  git(["checkout", "--detach", NANOCODER_COMMIT], dir);
  return dir;
}

function git(args: readonly string[], cwd?: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "git failed").trim();
    throw new Error(detail.split("\n")[0] ?? "git failed");
  }
  return result.stdout;
}

function readOutput(stdout: string): RunOutput {
  const lines = stdout.trim().split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (line?.startsWith("{")) return JSON.parse(line) as RunOutput;
  }
  throw new Error("nanocoder worker returned no JSON");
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
