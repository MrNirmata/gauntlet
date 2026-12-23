import { existsSync, mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { systemClock, VirtualClock } from "../../src/base/clock.ts";
import { findCommand, runCommand } from "../../src/base/command.ts";
import { silentLogger } from "../../src/base/log.ts";
import { commands } from "../../src/console/cli.ts";
import type {
  DeskRow,
  EvalRow,
  Page,
  SourceInfo,
  VerifyView,
} from "../../src/console/index.ts";
import { createRuntime } from "../../src/runtime/index.ts";
import { calls, makeAgent, makeTool, ok } from "../runtime/support.ts";
import { openBrowser } from "./browser.ts";
import {
  eventually,
  journalAt,
  login,
  openPage,
  START,
  sourceId,
  tempDir,
} from "./support.ts";

function start(cwd: string, argv: readonly string[], env = { USER: "ann" }) {
  const args = ["console", ...argv];
  const command = findCommand(commands, args);
  if (!command) throw new Error("no such command");
  const stop = new AbortController();
  const said = { out: "", err: "" };
  const done = runCommand(command, args, {
    stdout: (text) => {
      said.out += text;
    },
    stderr: (text) => {
      said.err += text;
    },
    cwd,
    env,
    signal: stop.signal,
  });
  return { said, done, stop: () => stop.abort() };
}

describe("gauntlet console", () => {
  it("prints a link that works once, keeps it out of the log, and ends when told", async () => {
    const { said, done, stop } = start(tempDir(), ["--port", "0"]);
    const link = await eventually(
      new VirtualClock(START),
      () => /http:\S+/.exec(said.out)?.[0],
    );
    const { origin, hostname, hash } = new URL(link);
    expect(hostname).toBe("127.0.0.1");
    const token = hash.slice("#token=".length);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect((await login(origin, token)).status).toBe(200);
    expect((await login(origin, token)).status).toBe(401);
    expect(said.err).not.toContain(token);
    stop();
    expect(await done).toBe(0);
    await expect(fetch(origin)).rejects.toThrow();
  });

  it.each(["0.0.0.0", "::", "192.168.1.5", "example.com", "localhost.example"])(
    "does not listen on %s without being told that it is meant",
    async (host) => {
      const { said, done } = start(tempDir(), ["--host", host, "--port", "0"]);
      expect(await done).toBe(2);
      expect(said.out).toBe("");
      expect(said.err).toContain("--expose");
    },
  );

  it.each([
    [["--port", "70000"], "--port"],
    [["--port", "1.5"], "--port"],
    [["--public-key", "missing.pem"], "missing.pem"],
    [["--unknown"], "--unknown"],
  ])("refuses %j", async (argv, word) => {
    const { said, done } = start(tempDir(), argv);
    expect(await done).not.toBe(0);
    expect(said.err).toContain(word);
    expect(said.out).toBe("");
  });

  it("does not start when nobody would answer for what is done", async () => {
    const { said, done } = start(tempDir(), [], { USER: "" });
    expect(await done).toBe(2);
    expect(said.err).toContain("--by");
  });
});

describe("gauntlet console demo", () => {
  it("fills a directory that the page says is a demo, with an approval that waits", async () => {
    const dir = tempDir();
    const { said, done } = start(dir, ["demo", "--state", "try"]);
    expect(await done).toBe(0);
    expect(said.out).toBe("gauntlet console --state try\n");
    const page = await openPage(
      path.join(dir, "try"),
      new VirtualClock(systemClock.now()),
      {
        isDemo: () => true,
      },
    );
    const browser = openBrowser(page);
    await browser.open("/");
    const text = browser.text();
    expect(text).toContain("made these journals with a scripted model");
    expect(text).toContain("Run refund?");
    expect(text).toContain("Did send_reply happen?");
    // The journals are real ones, and their chains hold.
    for (const { id } of (await page.get<Page<SourceInfo>>("journals")).body
      .rows) {
      const { body } = await page.post<VerifyView>("verify", { source: id });
      expect(body.ok).toBe(true);
    }
    const [desk] = (await page.get<Page<DeskRow>>("desks")).body.rows;
    expect(desk?.stage).toMatchObject({ stage: "paper", mode: "replay" });
    // One script solves every task. The other fails two of five trials.
    const evals = (await page.get<Page<EvalRow>>("evals")).body.rows;
    const rates = evals.map(({ subject, rate }) => [
      subject,
      rate?.value.toFixed(3),
    ]);
    expect(Object.fromEntries(rates)).toEqual({
      reference: "1.000",
      careless: "0.600",
    });
  }, 30_000);

  it("does not touch a directory that is there", async () => {
    const dir = tempDir();
    mkdirSync(path.join(dir, "mine"));
    const { said, done } = start(dir, ["demo", "--state", "mine"]);
    expect(await done).not.toBe(0);
    expect(said.err).toContain("is there already");
    expect(readdirSync(path.join(dir, "mine"))).toEqual([]);
    expect(existsSync(path.join(dir, ".gauntlet-demo"))).toBe(false);
  });
});

describe("a secret in a journal", () => {
  it("does not leave the server on any route", async () => {
    const secret = ["ghp", "_abcdefghijklmnopqrstuvwxyz0123456789"].join("");
    const password = "correct horse battery";
    const clock = new VirtualClock(START);
    const dir = tempDir();
    const journal = await journalAt(path.join(dir, "j"), clock);
    const runtime = createRuntime({ journal, clock, logger: silentLogger });
    const agent = makeAgent(
      [
        calls({
          name: "look",
          args: { token: password, note: `is ${secret}` },
        }),
        { text: `the key is ${secret}` },
      ],
      [makeTool("look", () => ok(`key ${secret}`))],
    );
    await runtime.run(agent, `use ${secret}`, { runId: "r" });
    // Written by something that has no redaction of its own.
    await journal.append([
      { stream: "note:x", type: "note", data: { password, text: secret } },
      // A name that nothing but the way out looks at.
      { stream: `note:${secret}`, type: "note", data: {} },
    ]);
    const page = await openPage(dir, clock);
    const source = await sourceId(page, "j");
    const routes = [
      "status",
      "waiting",
      "runs",
      `run?source=${source}&id=r`,
      `journal?source=${source}`,
    ];
    for (let seq = 1; seq <= journal.head().seq; seq += 1) {
      routes.push(`record?source=${source}&seq=${seq}`);
    }
    for (const route of routes) {
      const { status, text } = await page.get(route);
      expect(status, route).toBe(200);
      expect(text, route).not.toContain(secret);
      expect(text, route).not.toContain(password);
    }
  });
});
