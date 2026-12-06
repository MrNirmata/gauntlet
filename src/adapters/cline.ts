import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Adapter, AdapterRunInput, RunOutput } from "../types.ts";
import { runWorker, timeLeft } from "./worker.ts";

// sdk/packages/core/package.json version on this commit is 0.2.2.
// apps/vscode/package.json is 4.1.28. The pin is the commit.
const CLINE_COMMIT = "d92f9393acec3f7f6d8b2bdf59f2c7e1d23ccb87";

// createReadFilesTool and createEditorTool
// (sdk/packages/core/src/extensions/tools/definitions.ts),
// createFileReadExecutor and createEditorExecutor
// (sdk/packages/core/src/extensions/tools/executors). The vendor tree is
// those files at CLINE_COMMIT. Nothing is cloned and nothing is fetched.
export const clineAdapter: Adapter = {
  name: "cline",
  environment: "child",
  run(input) {
    const started = Date.now();
    if (input.aborted) {
      return Promise.resolve(abortedUnchecked());
    }
    if (!input.call) {
      return Promise.resolve(needsParsedCall());
    }
    const checkout = ensureCline();
    const timeoutMs = timeLeft(input.timeoutMs, started);
    if (timeoutMs === 0) {
      return Promise.reject(
        new Error(`adapter timed out after ${input.timeoutMs}ms`),
      );
    }
    const tsx = path.join(packageRoot(), "node_modules", ".bin", "tsx");
    const worker = path.join(packageRoot(), "src/adapters/cline-worker.ts");
    return runWorker({
      command: tsx,
      args: [worker, checkout],
      input: jobText(input),
      cwd: input.sandboxDir,
      ...(input.env === undefined ? {} : { env: input.env }),
      timeoutMs,
      label: "cline",
      parse: readOutput,
    });
  },
};

// AgentRuntime.throwIfAborted (sdk/packages/agents/src/agent-runtime.ts)
// returns before a tool runs when the run is aborted. This adapter does
// not call that class.
function abortedUnchecked(): RunOutput {
  return {
    status: "not-covered",
    reason: "abort check is in agent-runtime.ts, which this shim does not call",
  };
}

// --structured hands over the call. Without it there is nothing to give
// validateWithZod that Cline itself would have parsed.
function needsParsedCall(): RunOutput {
  return {
    status: "not-covered",
    reason: "Cline takes a parsed call, and this run did not pass one",
  };
}

function ensureCline(): string {
  // The worker's cwd is the sandbox, and it resolves this path from there.
  // A relative GAUNTLET_CLINE is the directory gauntlet was started in.
  const dir = path.resolve(
    process.env.GAUNTLET_CLINE ?? path.join(packageRoot(), "vendor", "cline"),
  );
  const marker = path.join(
    dir,
    "sdk/packages/core/src/extensions/tools/file-tools.ts",
  );
  if (!existsSync(marker)) {
    throw new Error(`cline vendor tree for ${CLINE_COMMIT} is missing`);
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
  throw new Error("cline worker returned no JSON");
}

function packageRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let hop = 0; hop < 6; hop += 1) {
    if (existsSync(path.join(dir, "package.json"))) return dir;
    dir = path.dirname(dir);
  }
  throw new Error("package root not found");
}
