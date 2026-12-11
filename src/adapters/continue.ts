import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Adapter, AdapterRunInput, RunOutput } from "../types.ts";
import { runWorker } from "./worker.ts";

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
  environment: "child",
  // Clone only once a probe is going to start the worker. An aborted
  // stream, or a run that did not pass a parsed call, never uses the
  // checkout. Those probes must not depend on git or npm.
  notCovered(input) {
    if (input.aborted) return abortedUnchecked();
    if (!input.call) return needsParsedCall();
    return undefined;
  },
  setup() {
    ensureContinue();
  },
  run(input) {
    if (input.aborted) {
      return Promise.resolve(abortedUnchecked());
    }
    if (!input.call) {
      return Promise.resolve(needsParsedCall());
    }
    const checkout = continueDir();
    const tsx = path.join(packageRoot(), "node_modules", ".bin", "tsx");
    const worker = path.join(packageRoot(), "src/adapters/continue-worker.ts");
    return runWorker({
      command: tsx,
      args: [
        "--tsconfig",
        path.join(checkout, "core/tsconfig.json"),
        worker,
        checkout,
      ],
      input: jobText(input),
      cwd: checkout,
      ...(input.env === undefined ? {} : { env: input.env }),
      timeoutMs: input.timeoutMs,
      label: "continue",
      parse: readOutput,
    });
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

// The worker is started in this directory. A relative path would be
// resolved again from there, including the tsconfig passed to tsx.
function continueDir(): string {
  return path.resolve(
    process.env.GAUNTLET_CONTINUE ??
      path.join(packageRoot(), "third_party", "continue"),
  );
}

function ensureContinue(): string {
  const dir = continueDir();
  let told = false;
  const tell = (): void => {
    if (told) return;
    told = true;
    process.stderr.write(
      "preparing continue (first run clones the pinned checkout)...\n",
    );
  };
  if (!existsSync(path.join(dir, ".git"))) {
    tell();
    mkdirSync(path.dirname(dir), { recursive: true });
    git(["clone", "--filter=blob:none", CONTINUE_URL, dir]);
  }
  const head = git(["rev-parse", "HEAD"], dir).trim();
  if (head !== CONTINUE_COMMIT) {
    tell();
    git(["fetch", "--depth", "1", "origin", CONTINUE_COMMIT], dir);
    git(["checkout", "--detach", CONTINUE_COMMIT], dir);
  }
  ensurePackages(dir, tell);
  return dir;
}

function ensurePackages(dir: string, tell: () => void): void {
  const modules = path.join(dir, "node_modules");
  if (
    existsSync(path.join(modules, "uri-js")) &&
    existsSync(path.join(modules, "ignore")) &&
    existsSync(path.join(modules, "untildify"))
  ) {
    return;
  }
  tell();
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

function packageRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let hop = 0; hop < 6; hop += 1) {
    if (existsSync(path.join(dir, "package.json"))) return dir;
    dir = path.dirname(dir);
  }
  throw new Error("package root not found");
}
