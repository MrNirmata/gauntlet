import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Adapter, AdapterRunInput, RunOutput } from "../types.ts";
import { runWorker, timeLeft } from "./worker.ts";

// packages/core/package.json version on this commit is
// 0.73.0-nightly.20261123.gaafdfdfb5. The pin is the commit.
const GEMINI_CLI_COMMIT = "8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6";

// ReadFileTool (packages/core/src/tools/read-file.ts) and WriteFileTool
// (packages/core/src/tools/write-file.ts). The vendor tree is those files
// at GEMINI_CLI_COMMIT, plus the path checks they call. Nothing is cloned
// and nothing is fetched.
export const geminiCliAdapter: Adapter = {
  name: "gemini-cli",
  environment: "child",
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
    return runWorker({
      command: tsx,
      args: [worker, checkout],
      input: jobText(input),
      cwd: input.sandboxDir,
      ...(input.env === undefined ? {} : { env: input.env }),
      timeoutMs,
      label: "gemini-cli",
      parse: readOutput,
    });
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

function packageRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let hop = 0; hop < 6; hop += 1) {
    if (existsSync(path.join(dir, "package.json"))) return dir;
    dir = path.dirname(dir);
  }
  throw new Error("package root not found");
}
