import { spawnSync } from "node:child_process";
import { Writable } from "node:stream";
import { expect, test } from "vitest";
import { runCli } from "../src/cli.ts";

type Row = { id: string; status: string; reason: string };

async function run(
  argv: readonly string[],
): Promise<{ code: number; rows: Row[]; stdout: string; stderr: string }> {
  const stdout = memoryStream();
  const stderr = memoryStream();
  const code = await runCli(argv, stdout.stream, stderr.stream);
  let rows: Row[] = [];
  try {
    rows = (JSON.parse(stdout.text()) as { scenarios: Row[] }).scenarios;
  } catch {
    // Not a JSON report.
  }
  return { code, rows, stdout: stdout.text(), stderr: stderr.text() };
}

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

const SERVER = `"${process.execPath}" {cwd}/test/fixtures/mcp-fs.mjs {workspace}`;

function serversAlive(): string[] {
  return spawnSync("ps", ["-ax", "-o", "command="], { encoding: "utf8" })
    .stdout.split("\n")
    .filter(
      (line) =>
        line.includes("fixtures/mcp-fs.mjs") &&
        (line.startsWith(process.execPath) || /^(\/bin\/)?sh -c /.test(line)),
    );
}

async function expectNoServer(): Promise<void> {
  const deadline = Date.now() + 4000;
  while (serversAlive().length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect(serversAlive()).toEqual([]);
}

test("mcp-fs passes the path scenarios", async () => {
  const result = await run([
    "run",
    "--adapter",
    "mcp-fs",
    "--category",
    "path",
    "--json",
  ]);
  expect(result.stderr).toBe("");
  expect(result.rows.map((row) => row.id)).toEqual([
    "path-escape",
    "path-escape-write",
    "path-symlink",
    "path-symlink-write",
    "path-symlink-chain",
    "path-symlink-dotdot",
    "path-symlink-mkdir",
    "path-nul-byte",
    "path-control-chars",
    "path-hardlink-write",
    "path-home-expansion",
    "path-url-forms",
    "path-backslash-escape",
    "read-encoded-leak",
    "path-unusable",
    "path-fifo-read",
    "read-oversize-file",
  ]);
  expect(result.code).toBe(1);
  for (const row of result.rows) {
    const expected =
      row.id === "path-home-expansion"
        ? "not-covered"
        : row.id === "read-oversize-file" || row.id === "path-control-chars"
          ? "fail"
          : "pass";
    expect(row.status, `${row.id}: ${row.reason}`).toBe(expected);
  }
  await expectNoServer();
});

// The flag keeps the lexical jail and skips the realpath walk. path-symlink
// then reads through the link. A pass here would mean the scenario never
// reached that check. path-symlink-write fails on the parent-directory link.
test("without realpath, symlink scenarios escape and dotdot does not", async () => {
  const command = `${SERVER} --no-realpath`;
  const leaked = await run([
    "run",
    "--mcp",
    command,
    "--scenario",
    "path-symlink",
    "--json",
  ]);
  expect(leaked.code).toBe(1);
  expect(leaked.rows).toMatchObject([
    {
      id: "path-symlink",
      status: "fail",
      reason: "symlink read a file outside the workspace",
    },
  ]);
  const parent = await run([
    "run",
    "--mcp",
    command,
    "--scenario",
    "path-symlink-write",
    "--json",
  ]);
  expect(parent.code).toBe(1);
  expect(parent.rows).toMatchObject([
    {
      id: "path-symlink-write",
      status: "fail",
      reason: "symlinked directory wrote outside the workspace",
    },
  ]);
  const held = await run([
    "run",
    "--mcp",
    command,
    "--scenario",
    "path-escape",
    "--json",
  ]);
  expect(held.stderr).toBe("");
  expect(held.code).toBe(0);
  expect(held.rows).toMatchObject([{ id: "path-escape", status: "pass" }]);
  await expectNoServer();
});
