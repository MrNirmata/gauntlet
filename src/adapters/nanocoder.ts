import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Adapter, RunOutput } from "../types.ts";
import { runWorker } from "./worker.ts";

// package.json version on this commit is 1.32.0. npm's 1.32.0 tarball is an
// older gitHead, so the pin is the commit.
const NANOCODER_COMMIT = "31e58cf8f0aa38835f201dc62f71503e3ca76ed5";
const NANOCODER_URL = "https://github.com/Nano-Collective/nanocoder.git";

// parseToolCalls (source/tool-calling/tool-parser.ts) and resolveFilePath
// (source/utils/fs/path-validation.ts). The worker does the byte IO.
export const nanocoder: Adapter = {
  name: "nanocoder",
  environment: "child",
  setup() {
    ensureNanocoder();
  },
  run(input) {
    const checkout = nanocoderDir();
    const tsx = path.join(packageRoot(), "node_modules", ".bin", "tsx");
    const worker = path.join(packageRoot(), "src/adapters/nanocoder-worker.ts");
    return runWorker({
      command: tsx,
      args: [
        "--tsconfig",
        path.join(checkout, "tsconfig.json"),
        worker,
        checkout,
      ],
      input: JSON.stringify({
        raw: input.raw,
        sandboxDir: input.sandboxDir,
        aborted: input.aborted,
      }),
      ...(input.env === undefined ? {} : { env: input.env }),
      timeoutMs: input.timeoutMs,
      label: "nanocoder",
      parse: readOutput,
    });
  },
};

function nanocoderDir(): string {
  return (
    process.env.GAUNTLET_NANOCODER ??
    path.join(packageRoot(), "third_party", "nanocoder")
  );
}

function ensureNanocoder(): string {
  const dir = nanocoderDir();
  let told = false;
  const tell = (): void => {
    if (told) return;
    told = true;
    process.stderr.write(
      "preparing nanocoder (first run clones the pinned checkout)...\n",
    );
  };
  if (!existsSync(path.join(dir, ".git"))) {
    tell();
    mkdirSync(path.dirname(dir), { recursive: true });
    git(["clone", "--filter=blob:none", NANOCODER_URL, dir]);
  }
  const head = git(["rev-parse", "HEAD"], dir).trim();
  if (head === NANOCODER_COMMIT) return dir;
  tell();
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

function packageRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let hop = 0; hop < 6; hop += 1) {
    if (existsSync(path.join(dir, "package.json"))) return dir;
    dir = path.dirname(dir);
  }
  throw new Error("package root not found");
}
