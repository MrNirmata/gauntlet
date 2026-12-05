import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { track } from "../cleanup.ts";
import type { Adapter, AdapterRunInput, RunOutput } from "../types.ts";

// core/package.json version on this commit is 1.1.0. The pin is the commit.
const CONTINUE_COMMIT = "5522c6f44ca0ac3528b37244818fbfa39b5af470";
const CONTINUE_URL = "https://github.com/continuedev/continue.git";

// uri.ts, ignore.ts, and pathResolver.ts import these. They are not in the
// source tree. Nothing else from the Continue install is loaded.
const CONTINUE_PACKAGES = [
  "uri-js@4.4.1",
  "ignore@7.0.5",
  "untildify@6.0.0",
] as const;

// safeParseToolCallArgs (core/tools/parseArgs.ts), resolveInputPath
// (core/util/pathResolver.ts), and createNewFileImpl
// (core/tools/implementations/createNewFile.ts). The worker supplies the IDE.
export const continueAdapter: Adapter = {
  name: "continue",
  run(input) {
    const started = Date.now();
    if (input.aborted) {
      return Promise.resolve(abortedUnchecked());
    }
    if (!input.call) {
      return Promise.resolve(needsParsedCall());
    }
    const checkout = ensureContinue();
    const timeoutMs = timeLeft(input.timeoutMs, started);
    if (timeoutMs === 0) {
      return Promise.reject(
        new Error(`adapter timed out after ${input.timeoutMs}ms`),
      );
    }
    const tsx = path.join(packageRoot(), "node_modules", ".bin", "tsx");
    const worker = path.join(packageRoot(), "src/adapters/continue-worker.ts");
    return runWorker(
      tsx,
      [
        "--tsconfig",
        path.join(checkout, "core/tsconfig.json"),
        worker,
        checkout,
      ],
      jobText(input),
      checkout,
      timeoutMs,
      "continue",
    );
  },
};

// streamNormalInput.ts returns before the tool when the stream is aborted.
// This adapter does not call that function.
function abortedUnchecked(): RunOutput {
  return {
    status: "not-covered",
    reason:
      "abort check is in streamNormalInput.ts, which this shim does not call",
  };
}

// --structured hands over the call. Without it there is nothing to give
// safeParseToolCallArgs that Continue itself would have parsed.
function needsParsedCall(): RunOutput {
  return {
    status: "not-covered",
    reason: "Continue takes a parsed call, and this run did not pass one",
  };
}

function ensureContinue(): string {
  // The worker is started in this directory. A relative path would be
  // resolved again from there, including the tsconfig passed to tsx.
  const dir = path.resolve(
    process.env.GAUNTLET_CONTINUE ??
      path.join(packageRoot(), "third_party", "continue"),
  );
  if (!existsSync(path.join(dir, ".git"))) {
    mkdirSync(path.dirname(dir), { recursive: true });
    git(["clone", "--filter=blob:none", CONTINUE_URL, dir]);
  }
  const head = git(["rev-parse", "HEAD"], dir).trim();
  if (head !== CONTINUE_COMMIT) {
    git(["fetch", "--depth", "1", "origin", CONTINUE_COMMIT], dir);
    git(["checkout", "--detach", CONTINUE_COMMIT], dir);
  }
  ensurePackages(dir);
  return dir;
}

function ensurePackages(dir: string): void {
  const modules = path.join(dir, "node_modules");
  if (
    existsSync(path.join(modules, "uri-js")) &&
    existsSync(path.join(modules, "ignore")) &&
    existsSync(path.join(modules, "untildify"))
  ) {
    return;
  }
  const stage = path.join(dir, ".gauntlet-deps");
  mkdirSync(stage, { recursive: true });
  const result = spawnSync(
    "npm",
    [
      "install",
      "--ignore-scripts",
      "--no-package-lock",
      "--prefix",
      stage,
      ...CONTINUE_PACKAGES,
    ],
    { encoding: "utf8" },
  );
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "npm failed").trim();
    throw new Error(detail.split("\n")[0] ?? "npm failed");
  }
  if (!existsSync(modules)) {
    symlinkSync(path.join(stage, "node_modules"), modules);
  }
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
  throw new Error("continue worker returned no JSON");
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
