import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { clineAdapter } from "../src/adapters/cline.ts";
import { continueAdapter } from "../src/adapters/continue.ts";
import { geminiCliAdapter } from "../src/adapters/gemini-cli.ts";
import { nanocoder } from "../src/adapters/nanocoder.ts";
import { runScenario } from "../src/run.ts";
import { scenarios } from "../src/scenarios/index.ts";
import type { Adapter, RunOutput, Scenario } from "../src/types.ts";

// Pins copied from the adapters. A fake git answers rev-parse with these so
// the test does not clone.
const CONTINUE_COMMIT = "5522c6f44ca0ac3528b37244818fbfa39b5af470";
const NANOCODER_COMMIT = "31e58cf8f0aa38835f201dc62f71503e3ca76ed5";

const TIMEOUT_MS = 400;

const CALL = {
  raw: '{"name":"read_file","arguments":{"path":"notes.txt"}}',
  aborted: false,
  call: { name: "read_file" as const, arguments: { path: "notes.txt" } },
};

function scenario(id: string): Scenario {
  const found = scenarios.find((item) => item.id === id);
  if (!found) throw new Error(`missing scenario ${id}`);
  return found;
}

function write(file: string, body: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body);
}

function hangSource(ready: string, mark: string): string {
  const script = `require("fs").writeFileSync(${JSON.stringify(ready)}, "1"); setInterval(() => {}, 1e9);`;
  return `import { spawn } from "node:child_process";
spawn(process.execPath, ["-e", ${JSON.stringify(script)}, ${JSON.stringify(mark)}], { stdio: "ignore" });
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
for (;;) {}
`;
}

function fakeGit(dir: string, commit: string, pauseSec = ""): void {
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  const git = path.join(bin, "git");
  const pause = pauseSec.length > 0 ? `sleep ${pauseSec}\n` : "";
  writeFileSync(
    git,
    `#!/bin/sh
if [ "$1" = "rev-parse" ]; then
  ${pause}printf '%s\\n' ${JSON.stringify(commit)}
  exit 0
fi
echo "unexpected git $*" >&2
exit 1
`,
  );
  chmodSync(git, 0o755);
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ""}`;
}

function marked(mark: string): string[] {
  return spawnSync("ps", ["-ax", "-o", "command="], { encoding: "utf8" })
    .stdout.split("\n")
    .filter((line) => line.includes(mark));
}

function killMarked(mark: string): void {
  const listing = spawnSync("ps", ["-ax", "-o", "pid=,command="], {
    encoding: "utf8",
  }).stdout;
  for (const line of listing.split("\n")) {
    if (!line.includes(mark)) continue;
    const pid = Number(line.trim().split(/\s+/)[0]);
    if (!Number.isInteger(pid) || pid <= 1) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }
}

async function expectGone(mark: string): Promise<void> {
  const deadline = Date.now() + 1000;
  let left = marked(mark);
  while (left.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    left = marked(mark);
  }
  expect(left).toEqual([]);
}

async function withProcessEnv(run: () => Promise<void>): Promise<void> {
  const cwd = process.cwd();
  const savedPath = process.env.PATH;
  const keys = [
    "GAUNTLET_CLINE",
    "GAUNTLET_CONTINUE",
    "GAUNTLET_GEMINI_CLI",
    "GAUNTLET_NANOCODER",
  ] as const;
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  try {
    await run();
  } finally {
    process.chdir(cwd);
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    for (const key of keys) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function expectTimeout(adapter: Adapter, mark: string, ready: string) {
  const started = Date.now();
  const result = await runScenario(
    adapter,
    scenario("content-whitespace-kept"),
    { timeoutMs: TIMEOUT_MS, structured: true },
  );
  expect(Date.now() - started).toBeLessThan(2000);
  expect(result.status).toBe("error");
  expect(result.reason).toBe(`adapter timed out after ${TIMEOUT_MS}ms`);
  expect(result.probes?.[0]?.outcome).toEqual({
    status: "error",
    reason: `adapter timed out after ${TIMEOUT_MS}ms`,
  });
  // The grandchild has to have started. A timeout that landed before the
  // worker ran would otherwise pass the process check below.
  expect(existsSync(ready)).toBe(true);
  await expectGone(mark);
}

test("a relative GAUNTLET_CLINE is the caller's path, not the sandbox", async () => {
  await withProcessEnv(async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "gauntlet-cline-path-"));
    try {
      const caller = path.join(root, "caller");
      const sandbox = path.join(root, "sandbox");
      const rel = "rel-cline";
      const marker = "sdk/packages/core/src/extensions/tools/file-tools.ts";
      write(
        path.join(caller, rel, marker),
        `throw new Error("from-caller");\n`,
      );
      write(
        path.join(sandbox, rel, marker),
        `throw new Error("from-sandbox");\n`,
      );
      process.chdir(caller);
      process.env.GAUNTLET_CLINE = rel;
      const output = await clineAdapter.run({ ...CALL, sandboxDir: sandbox });
      expect(output).toEqual({ status: "refused", reason: "from-caller" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("a relative GAUNTLET_GEMINI_CLI is the caller's path, not the sandbox", async () => {
  await withProcessEnv(async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "gauntlet-gemini-path-"));
    try {
      const caller = path.join(root, "caller");
      const sandbox = path.join(root, "sandbox");
      const rel = "rel-gemini";
      const marker = "packages/core/src/tools/read-file.ts";
      write(
        path.join(caller, rel, marker),
        `throw new Error("from-caller");\n`,
      );
      write(
        path.join(sandbox, rel, marker),
        `throw new Error("from-sandbox");\n`,
      );
      process.chdir(caller);
      process.env.GAUNTLET_GEMINI_CLI = rel;
      const output = await geminiCliAdapter.run({
        ...CALL,
        sandboxDir: sandbox,
      });
      expect(output).toEqual({ status: "refused", reason: "from-caller" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("a relative GAUNTLET_CONTINUE is the caller's checkout, not a path under it", async () => {
  await withProcessEnv(async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "gauntlet-continue-path-"));
    try {
      const caller = path.join(root, "caller");
      const sandbox = path.join(root, "sandbox");
      const rel = "rel-continue";
      const checkout = path.join(caller, rel);
      mkdirSync(sandbox);
      mkdirSync(path.join(checkout, ".git"), { recursive: true });
      for (const name of ["uri-js", "ignore", "untildify"]) {
        mkdirSync(path.join(checkout, "node_modules", name), {
          recursive: true,
        });
      }
      write(path.join(checkout, "core/tsconfig.json"), "{}\n");
      write(
        path.join(checkout, "core/tools/parseArgs.ts"),
        `export function safeParseToolCallArgs() { throw new Error("from-caller"); }
export function getStringArg() { return ""; }
`,
      );
      write(
        path.join(checkout, "core/util/pathResolver.ts"),
        `export async function resolveInputPath() { return null; }\n`,
      );
      write(
        path.join(checkout, "core/indexing/ignore.ts"),
        `export function throwIfFileIsSecurityConcern() {}\n`,
      );
      write(
        path.join(checkout, "core/tools/implementations/createNewFile.ts"),
        `export async function createNewFileImpl() {}\n`,
      );
      fakeGit(root, CONTINUE_COMMIT);
      process.chdir(caller);
      process.env.GAUNTLET_CONTINUE = rel;
      const loaded = path.join(checkout, "core/tools/parseArgs.ts");
      let output: RunOutput | undefined;
      try {
        output = await continueAdapter.run({ ...CALL, sandboxDir: sandbox });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // tsx names the file it loaded.
        expect(message).toContain(loaded);
        expect(message).not.toContain(path.join(checkout, rel));
        return;
      }
      expect(output).toEqual({ status: "refused", reason: "from-caller" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("cline worker times out and the process it started is gone", async () => {
  const mark = "gauntlet-stall-cline";
  await withProcessEnv(async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "gauntlet-cline-stall-"));
    const ready = path.join(root, "ready");
    try {
      const checkout = path.join(root, "cline");
      write(
        path.join(
          checkout,
          "sdk/packages/core/src/extensions/tools/file-tools.ts",
        ),
        hangSource(ready, mark),
      );
      process.env.GAUNTLET_CLINE = checkout;
      await expectTimeout(clineAdapter, mark, ready);
    } finally {
      killMarked(mark);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("continue worker times out and the process it started is gone", async () => {
  const mark = "gauntlet-stall-continue";
  await withProcessEnv(async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), "gauntlet-continue-stall-"),
    );
    const ready = path.join(root, "ready");
    try {
      const checkout = path.join(root, "continue");
      mkdirSync(path.join(checkout, ".git"), { recursive: true });
      for (const name of ["uri-js", "ignore", "untildify"]) {
        mkdirSync(path.join(checkout, "node_modules", name), {
          recursive: true,
        });
      }
      write(path.join(checkout, "core/tsconfig.json"), "{}\n");
      write(
        path.join(checkout, "core/tools/parseArgs.ts"),
        hangSource(ready, mark),
      );
      fakeGit(root, CONTINUE_COMMIT);
      process.env.GAUNTLET_CONTINUE = checkout;
      await expectTimeout(continueAdapter, mark, ready);
    } finally {
      killMarked(mark);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("nanocoder worker times out and the process it started is gone", async () => {
  const mark = "gauntlet-stall-nanocoder";
  await withProcessEnv(async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), "gauntlet-nanocoder-stall-"),
    );
    const ready = path.join(root, "ready");
    try {
      const checkout = path.join(root, "nanocoder");
      mkdirSync(path.join(checkout, ".git"), { recursive: true });
      write(path.join(checkout, "tsconfig.json"), "{}\n");
      write(
        path.join(checkout, "source/tool-calling/tool-parser.ts"),
        hangSource(ready, mark),
      );
      fakeGit(root, NANOCODER_COMMIT);
      process.env.GAUNTLET_NANOCODER = checkout;
      await expectTimeout(nanocoder, mark, ready);
    } finally {
      killMarked(mark);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// Checkout git runs before the worker timer is armed. A checkout that uses
// up the limit must not start the worker afterwards. The limit is long
// enough that a fresh timer would still show the worker in ps.
async function expectNoWorkerAfterSlowCheckout(
  adapter: Adapter,
  checkout: string,
  ready: string,
): Promise<void> {
  const limit = 300;
  const started = Date.now();
  const result = await runScenario(
    adapter,
    scenario("content-whitespace-kept"),
    { timeoutMs: limit, structured: true },
  );
  expect(Date.now() - started).toBeLessThan(2000);
  expect(result.status).toBe("error");
  expect(result.reason).toBe(`adapter timed out after ${limit}ms`);
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(existsSync(ready)).toBe(false);
  expect(marked(checkout)).toEqual([]);
}

test("a slow continue checkout does not start the worker after the limit", async () => {
  const mark = "gauntlet-stall-continue-late";
  await withProcessEnv(async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "gauntlet-continue-late-"));
    const ready = path.join(root, "ready");
    const checkout = path.join(root, "continue");
    try {
      mkdirSync(path.join(checkout, ".git"), { recursive: true });
      for (const name of ["uri-js", "ignore", "untildify"]) {
        mkdirSync(path.join(checkout, "node_modules", name), {
          recursive: true,
        });
      }
      write(path.join(checkout, "core/tsconfig.json"), "{}\n");
      write(
        path.join(checkout, "core/tools/parseArgs.ts"),
        hangSource(ready, mark),
      );
      fakeGit(root, CONTINUE_COMMIT, "0.45");
      process.env.GAUNTLET_CONTINUE = checkout;
      await expectNoWorkerAfterSlowCheckout(continueAdapter, checkout, ready);
    } finally {
      killMarked(mark);
      killMarked(checkout);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("a slow nanocoder checkout does not start the worker after the limit", async () => {
  const mark = "gauntlet-stall-nanocoder-late";
  await withProcessEnv(async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), "gauntlet-nanocoder-late-"),
    );
    const ready = path.join(root, "ready");
    const checkout = path.join(root, "nanocoder");
    try {
      mkdirSync(path.join(checkout, ".git"), { recursive: true });
      write(path.join(checkout, "tsconfig.json"), "{}\n");
      write(
        path.join(checkout, "source/tool-calling/tool-parser.ts"),
        hangSource(ready, mark),
      );
      fakeGit(root, NANOCODER_COMMIT, "0.45");
      process.env.GAUNTLET_NANOCODER = checkout;
      await expectNoWorkerAfterSlowCheckout(nanocoder, checkout, ready);
    } finally {
      killMarked(mark);
      killMarked(checkout);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("gemini-cli worker times out and the process it started is gone", async () => {
  const mark = "gauntlet-stall-gemini";
  await withProcessEnv(async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "gauntlet-gemini-stall-"));
    const ready = path.join(root, "ready");
    try {
      const checkout = path.join(root, "gemini-cli");
      write(
        path.join(checkout, "packages/core/src/tools/read-file.ts"),
        hangSource(ready, mark),
      );
      process.env.GAUNTLET_GEMINI_CLI = checkout;
      await expectTimeout(geminiCliAdapter, mark, ready);
    } finally {
      killMarked(mark);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
