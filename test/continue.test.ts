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
import { Writable } from "node:stream";
import { expect, test } from "vitest";
import { continueAdapter } from "../src/adapters/continue.ts";
import { adapters } from "../src/adapters/index.ts";
import { runCli } from "../src/cli.ts";
import { runAll } from "../src/run.ts";
import { scenarios } from "../src/scenarios/index.ts";

test("continue is registered when its worker is on disk", () => {
  expect(adapters.map((item) => item.name)).toContain("continue");
});

test("continue does not parse raw model text", async () => {
  const output = await continueAdapter.run({
    raw: '{"name":"read_file","arguments":{"path":"notes.txt"}}',
    sandboxDir: "/tmp",
    aborted: false,
  });
  expect(output).toEqual({
    status: "not-covered",
    reason: "Continue takes a parsed call, and this run did not pass one",
  });
});

test("continue does not clone when no probe starts the worker", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "gauntlet-continue-skip-"));
  const bin = path.join(root, "bin");
  const git = path.join(bin, "git");
  const mark = path.join(root, "git-called");
  mkdirSync(bin);
  writeFileSync(git, `#!/bin/sh\ntouch ${JSON.stringify(mark)}\nexit 1\n`);
  chmodSync(git, 0o755);
  const savedPath = process.env.PATH;
  const saved = process.env.GAUNTLET_CONTINUE;
  process.env.PATH = `${bin}${path.delimiter}${savedPath ?? ""}`;
  process.env.GAUNTLET_CONTINUE = path.join(root, "continue");
  try {
    const scenario = scenarios.find((item) => item.id === "truncated-json");
    if (!scenario) throw new Error("missing scenario truncated-json");
    const results = await runAll(continueAdapter, [scenario]);
    expect(results[0]?.status).toBe("not-covered");
    expect(results[0]?.reason).toBe(
      "Continue takes a parsed call, and this run did not pass one",
    );
    expect(existsSync(mark)).toBe(false);
    const stdout = memoryStream();
    const stderr = memoryStream();
    const code = await runCli(
      [
        "run",
        "--adapter",
        "continue",
        "--name",
        "renamed",
        "--scenario",
        "truncated-json",
      ],
      stdout.stream,
      stderr.stream,
    );
    expect(code).toBe(0);
    expect(stdout.text()).toContain("adapter: renamed\n");
    expect(stdout.text()).toContain("not-covered");
    expect(stderr.text()).toBe("");
    expect(existsSync(mark)).toBe(false);
  } finally {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    if (saved === undefined) delete process.env.GAUNTLET_CONTINUE;
    else process.env.GAUNTLET_CONTINUE = saved;
    rmSync(root, { recursive: true, force: true });
  }
});

function memoryStream(): { stream: Writable; text: () => string } {
  let body = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      body += String(chunk);
      callback();
    },
  });
  return { stream, text: () => body };
}

test("continue does not decide an aborted stream", async () => {
  const output = await continueAdapter.run({
    raw: '{"name":"write_file","arguments":{"path":"notes.txt","content":"x"}}',
    sandboxDir: "/tmp",
    aborted: true,
    call: {
      name: "write_file",
      arguments: { path: "notes.txt", content: "x" },
    },
  });
  expect(output).toEqual({
    status: "not-covered",
    reason:
      "abort check is in streamNormalInput.ts, which this shim does not call",
  });
});
