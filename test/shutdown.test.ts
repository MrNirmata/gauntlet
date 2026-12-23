import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import {
  SHUTDOWN_EOF_MS,
  SHUTDOWN_ORPHAN_MS,
  SHUTDOWN_TERM_MS,
} from "../src/adapters/mcp.ts";
import { formatScan, formatScanJson } from "../src/scan/report.ts";
import { type ScanReport, scanMcp } from "../src/scan/scan.ts";

// Short enough that the three servers overlap in well under a second, and
// long enough that a process which exits on EOF is not reported by mistake.
const EOF_MS = 100;
const TERM_MS = 100;

test("shutdown waits default to the spec windows", () => {
  expect(SHUTDOWN_EOF_MS).toBe(2000);
  expect(SHUTDOWN_TERM_MS).toBe(3000);
  expect(SHUTDOWN_ORPHAN_MS).toBe(200);
});

type Ran = {
  report?: ScanReport;
  thrown?: unknown;
  dead: boolean;
};

async function runMode(
  mode: string,
  extra: { only?: readonly string[]; timeoutMs?: number } = {},
): Promise<Ran> {
  const dir = mkdtempSync(
    path.join(realpathSync(os.tmpdir()), "gauntlet-shutdown-"),
  );
  const pidFile = path.join(dir, "pid");
  const command = `"${process.execPath}" "${path.join(process.cwd(), "test/fixtures/mcp-shutdown.mjs")}" ${mode} "${pidFile}"`;
  try {
    let report: ScanReport | undefined;
    let thrown: unknown;
    try {
      report = await scanMcp({
        command,
        name: mode,
        timeoutMs: extra.timeoutMs ?? 1500,
        only: extra.only ?? ["ping"],
        skip: [],
        ignored: [],
        write: false,
        destructive: false,
        env: {},
        maxCallsPerTool: 20,
        planOnly: false,
        shutdownEofMs: EOF_MS,
        shutdownTermMs: TERM_MS,
        shutdownOrphanMs: 50,
      });
    } catch (error) {
      thrown = error;
    }
    const pid = Number(readFileSync(pidFile, "utf8"));
    return {
      ...(report === undefined ? {} : { report }),
      ...(thrown === undefined ? {} : { thrown }),
      dead: await waitDead(pid),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function waitDead(pid: number): Promise<boolean> {
  const deadline = Date.now() + 1000;
  const look = (): boolean => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  };
  return new Promise((resolve) => {
    const tick = (): void => {
      if (look() || Date.now() >= deadline) {
        resolve(look());
        return;
      }
      setTimeout(tick, 20);
    };
    tick();
  });
}

function serversLeft(): string[] {
  return spawnSync("ps", ["-ax", "-o", "command="], { encoding: "utf8" })
    .stdout.split("\n")
    .filter((line) => line.includes("fixtures/mcp-shutdown.mjs"));
}

function kinds(report: ScanReport): string[] {
  return report.findings.map((finding) => finding.kind);
}

test("a server that exits on stdin EOF has no shutdown finding and no process left", async () => {
  const [eof, term, kill] = await Promise.all([
    runMode("eof"),
    runMode("term"),
    runMode("kill"),
  ]);

  expect(eof.thrown).toBeUndefined();
  expect(kinds(eof.report as ScanReport)).toEqual([]);
  expect(eof.dead).toBe(true);

  expect(term.thrown).toBeUndefined();
  const termReport = term.report as ScanReport;
  expect(kinds(termReport)).toEqual(["shutdown-ignores-eof"]);
  const ignored = termReport.findings[0];
  expect(ignored).toMatchObject({
    tier: "robustness",
    tool: "(shutdown)",
    cwe: ["CWE-404"],
  });
  expect(ignored?.detail).toContain(
    `still running ${EOF_MS}ms after its input closed`,
  );
  expect(ignored?.detail).toMatch(/exited on SIGTERM after (\d+)ms/);
  const termMs = Number(ignored?.detail.match(/after (\d+)ms/)?.[1]);
  expect(termMs).toBeGreaterThanOrEqual(EOF_MS);
  expect(termMs).toBeLessThan(EOF_MS + TERM_MS + 1000);
  expect(term.dead).toBe(true);

  expect(kill.thrown).toBeUndefined();
  const killReport = kill.report as ScanReport;
  expect(kinds(killReport)).toEqual([
    "shutdown-ignores-eof",
    "shutdown-needs-kill",
  ]);
  expect(killReport.findings[0]?.detail).toContain(
    `still running ${EOF_MS}ms after its input closed`,
  );
  expect(killReport.findings[0]?.detail).not.toMatch(/SIGTERM/);
  const killed = killReport.findings[1];
  expect(killed).toMatchObject({ tier: "robustness", tool: "(shutdown)" });
  expect(killed?.detail).toContain(`still running ${TERM_MS}ms after SIGTERM`);
  expect(killed?.detail).toMatch(/killed after (\d+)ms/);
  const killMs = Number(killed?.detail.match(/killed after (\d+)ms/)?.[1]);
  expect(killMs).toBeGreaterThanOrEqual(EOF_MS + TERM_MS);
  expect(kill.dead).toBe(true);

  const printed = JSON.parse(formatScanJson(killReport)) as {
    findings: { kind: string; fix: string }[];
  };
  expect(
    printed.findings[0]?.fix.startsWith("Exit when stdin reaches EOF:"),
  ).toBe(true);
  expect(printed.findings[1]?.fix.length).toBeGreaterThan(20);
  expect(serversLeft()).toEqual([]);
});

test("a scan that fails or times out still reaps a server that traps SIGTERM", async () => {
  const [miss, stall] = await Promise.all([
    runMode("kill", { only: ["no-such"] }),
    // Long enough for a busy machine to start it.
    runMode("stall", { timeoutMs: 4000 }),
  ]);
  expect(miss.thrown).toBeInstanceOf(Error);
  expect((miss.thrown as Error).message).toMatch(/no tool named no-such/);
  expect(miss.dead).toBe(true);
  expect(stall.thrown).toBeInstanceOf(Error);
  expect((stall.thrown as Error).message).toMatch(/timed out/);
  expect(stall.dead).toBe(true);
  expect(serversLeft()).toEqual([]);
});

// sh -c without exec keeps a shell in front of the server. sh -c 'exec ...'
// replaces that shell, so the process that exits is the server. The tree is
// read from /proc, so this is Linux only.
test.skipIf(process.platform !== "linux")(
  "a wrapper that does not exec leaves a descendant, and exec does not",
  async () => {
    const fixture = path.join(process.cwd(), "test/fixtures/mcp-shutdown.mjs");
    const wrapped = await runWrapped(fixture, false);
    const replaced = await runWrapped(fixture, true);

    expect(wrapped.thrown).toBeUndefined();
    const wrappedReport = wrapped.report as ScanReport;
    expect(kinds(wrappedReport)).toEqual([
      "shutdown-ignores-eof",
      "shutdown-orphans-descendants",
    ]);
    const orphan = wrappedReport.findings[1];
    expect(orphan).toMatchObject({
      tier: "robustness",
      tool: "(shutdown)",
      cwe: ["CWE-404"],
      call: "{}",
    });
    expect(orphan?.detail).toMatch(
      /direct child exited but descendants survived: \d+ \(/,
    );
    // The fixture sits in a directory longer than one argument is allowed
    // to show. The cut has to keep the script name at the end of that path.
    expect(orphan?.detail).toContain("mcp-shutdown.mjs");
    expect(orphan?.detail).toMatch(/\.\.\.[^)]*mcp-shutdown\.mjs/);
    expect(orphan?.detail).not.toContain("p".repeat(120));
    expect(wrappedReport.findings[0]?.detail).not.toMatch(/exited on SIGTERM/);
    expect(wrapped.dead).toBe(true);

    expect(replaced.thrown).toBeUndefined();
    const replacedReport = replaced.report as ScanReport;
    expect(kinds(replacedReport)).toEqual(["shutdown-ignores-eof"]);
    expect(replacedReport.findings[0]?.detail).toMatch(
      /exited on SIGTERM after (\d+)ms/,
    );
    expect(replaced.dead).toBe(true);

    const printed = JSON.parse(formatScanJson(wrappedReport)) as {
      findings: { kind: string; fix: string }[];
      shutdownDescendants?: string;
    };
    const fix = printed.findings.find(
      (finding) => finding.kind === "shutdown-orphans-descendants",
    )?.fix;
    expect(fix).toMatch(/exec/i);
    expect(fix).toContain("kill(-pgid)");
    expect(fix).toContain("setsid");
    expect(printed.shutdownDescendants).toBeUndefined();
    const noted = formatScan({
      ...wrappedReport,
      shutdownDescendants: "not-covered",
    });
    expect(noted).toContain("not covered");
    expect(serversLeft()).toEqual([]);
  },
);

async function runWrapped(fixture: string, exec: boolean): Promise<Ran> {
  const dir = mkdtempSync(
    path.join(realpathSync(os.tmpdir()), "gauntlet-shutdown-"),
  );
  const pidFile = path.join(dir, "pid");
  // Longer than the finding keeps of one argument, so a head cut would
  // drop the script name that the assertion looks for.
  const nest = path.join(dir, "p".repeat(120));
  mkdirSync(nest);
  const script = path.join(nest, "mcp-shutdown.mjs");
  symlinkSync(fixture, script);
  const server = `"${process.execPath}" "${script}" term "${pidFile}"`;
  const command = `sh -c ${quote(exec ? `exec ${server}` : server)}`;
  try {
    let report: ScanReport | undefined;
    let thrown: unknown;
    try {
      report = await scanMcp({
        command,
        name: exec ? "exec" : "wrapper",
        timeoutMs: 1500,
        only: ["ping"],
        skip: [],
        ignored: [],
        write: false,
        destructive: false,
        env: {},
        maxCallsPerTool: 20,
        planOnly: false,
        shutdownEofMs: EOF_MS,
        shutdownTermMs: TERM_MS,
        shutdownOrphanMs: 50,
      });
    } catch (error) {
      thrown = error;
    }
    const pid = Number(readFileSync(pidFile, "utf8"));
    return {
      ...(report === undefined ? {} : { report }),
      ...(thrown === undefined ? {} : { thrown }),
      dead: await waitDead(pid),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}
