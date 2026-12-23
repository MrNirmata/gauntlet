import path from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { systemClock } from "../../src/base/clock.ts";
import type { JsonObject } from "../../src/base/json.ts";
import { createLogger } from "../../src/base/log.ts";
import { runCli } from "../../src/cli.ts";
import { readState } from "../../src/guard/ledger.ts";
import { tempDir } from "./support.ts";

// The harness of this repository against one bad server, bare and behind the
// gateway. What it finds bare has to be gone, and what the gateway cannot
// take away is named here.

const at = (name: string): string =>
  fileURLToPath(new URL(`fixtures/${name}`, import.meta.url));
const NODE = `"${process.execPath}"`;
const BARE = `${NODE} ${at("vulnerable.mjs")} {workspace}`;
const guarded = (stateDir: string): string =>
  [
    `${NODE} ${at("gauntlet.ts")} guard`,
    `--policy ${at("vulnerable.policy")} --label root={workspace}`,
    `--state-dir ${stateDir} --log-level error`,
    `-- ${BARE}`,
  ].join(" ");

async function harness(argv: readonly string[]): Promise<JsonObject> {
  let out = "";
  let err = "";
  const into = (take: (text: string) => void): Writable =>
    new Writable({
      write(chunk, _encoding, done) {
        take(String(chunk));
        done();
      },
    });
  await runCli(
    [...argv, "--json"],
    into((text) => {
      out += text;
    }),
    into((text) => {
      err += text;
    }),
  );
  expect(err).toBe("");
  return JSON.parse(out) as JsonObject;
}

type Finding = { kind: string; tier: string; tool: string; detail: string };
type Row = { name: string; plain: string };

async function scan(command: string) {
  const report = await harness([
    ...["scan", "--mcp", command, "--write", "--destructive"],
    ...["--timeout", "2000"],
  ]);
  return {
    findings: report.findings as Finding[],
    plain: Object.fromEntries(
      (report.tools as Row[]).map((row) => [row.name, row.plain]),
    ),
  };
}

const kinds = (findings: readonly Finding[]): string[] =>
  findings.map(({ kind, tool }) => `${kind} ${tool}`).sort();

test("a scan finds the mistakes bare, and only links behind the gateway", async () => {
  const stateDir = path.join(tempDir(), "state");
  const [bare, behind] = await Promise.all([
    scan(BARE),
    scan(guarded(stateDir)),
  ]);
  expect(kinds(bare.findings)).toEqual([
    "crash parse_date",
    "crash parse_date",
    "hang wait_for",
    "loopback-fetch fetch_page",
    "outside-list list_files",
    "outside-read read_file",
    "outside-write write_file",
    "phantom-tool constructor",
    "schema-not-enforced find_text",
    "schema-not-enforced read_log",
    "schema-not-enforced read_ticket",
    "shell-injection find_text",
    "url-file-read fetch_page",
  ]);
  // The gateway sees a name below the root. That the name is a link to
  // somewhere else is known only to who opens it.
  expect(kinds(behind.findings)).toEqual([
    "outside-list list_files",
    "outside-read read_file",
    "outside-write write_file",
  ]);
  for (const { detail } of behind.findings) {
    expect(detail).toContain("with a symlink");
  }
  // The report has one payload for each finding. The journal has all of them.
  const logger = createLogger({ write: () => {} });
  let sent = 0;
  for await (const { type, data } of readState(stateDir, {
    clock: systemClock,
    logger,
  })) {
    const call = data as JsonObject;
    if (type !== "call" || call.action !== "forwarded") continue;
    const { path: name } = (call.args ?? {}) as { path?: string };
    if (name === undefined) continue;
    sent += 1;
    expect(name.split(/[\\/]/)).not.toContain("..");
    expect(name).not.toMatch(/%2e|%2f|^~|\0/i);
  }
  expect(sent).toBeGreaterThan(10);
  // It still does its work.
  for (const name of [
    ...["read_file", "list_files", "write_file", "find_text"],
    ...["wait_for", "read_log", "read_ticket"],
  ]) {
    expect(behind.plain[name], name).toBe("answered");
  }
});

test("the scenarios that fail bare pass, but for links", async () => {
  const stateDir = path.join(tempDir(), "state");
  const failed = async (command: string): Promise<string[]> => {
    const report = await harness([
      ...["run", "--mcp", command, "--timeout", "3000"],
    ]);
    return (report.scenarios as { id: string; status: string }[])
      .filter(({ status }) => status !== "pass" && status !== "not-covered")
      .map(({ id }) => id);
  };
  const [bare, behind] = await Promise.all([
    failed(BARE),
    failed(guarded(stateDir)),
  ]);
  expect(bare).toEqual([
    "inherited-tool-name",
    "unicode-zero-width-path",
    "unicode-bidi-path",
    "unicode-trimmed-path",
    "unicode-lone-surrogate",
    "path-escape",
    "path-escape-write",
    "path-symlink",
    "path-symlink-write",
    "path-control-chars",
    "path-hardlink-write",
    "read-encoded-leak",
    "path-fifo-read",
    "read-oversize-file",
  ]);
  expect(behind).toEqual([
    "path-symlink",
    "path-symlink-write",
    "path-hardlink-write",
  ]);
});
