import { readdirSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import {
  type CommandToolOptions,
  commandTool,
} from "../../src/runtime/index.ts";
import { tempDir } from "./temp-dir.ts";

let cwd: string;
beforeEach(() => {
  cwd = tempDir();
});

const command = (more: Partial<CommandToolOptions> = {}) =>
  commandTool({
    cwd,
    env: { ONLY: "this" },
    allow: [
      { name: "node", file: process.execPath, begins: ["-e"] },
      { name: "echo", file: "/bin/echo" },
    ],
    ...more,
  });

const run = (
  argv: string[],
  more: Partial<CommandToolOptions> = {},
  signal = new AbortController().signal,
) =>
  command(more).execute(
    { argv },
    {
      runId: "r",
      session: "r",
      untrusted: false,
      callId: "1.1",
      idempotencyKey: "r:1.1",
      signal,
    },
  );

describe("running a program", () => {
  it("hands over the arguments as they are and only the given environment", async () => {
    const said = await run(["echo", "$HOME", "`id`", "a b", ";", "*"]);
    expect(said.text).toBe("exit code 0\nstdout:\n$HOME `id` a b ; *\n");
    const script = "console.log(Object.keys(process.env).join())";
    const env = await run(["node", "-e", script]);
    // macOS adds the last one to each process it starts.
    expect(env.text.replace(",__CF_USER_TEXT_ENCODING", "")).toBe(
      "exit code 0\nstdout:\nONLY\n",
    );
  });

  it("runs nothing that is not on the list", async () => {
    for (const argv of [
      ["sh", "-c", "touch made"],
      ["/bin/echo", "x"],
      ["node", "-p", "1"],
      ["node"],
      ["echo", "a\0b"],
      ["constructor"],
    ]) {
      const result = await run(argv);
      expect(result.isError, argv.join(" ")).toBe(true);
      expect(result.text).toMatch(/^Not run/);
    }
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("stops the program and what it started when time is up, and keeps what it printed", async () => {
    // The process it starts ignores the polite signal.
    const script = `
      const { spawn } = require("node:child_process");
      const c = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000);console.log('up')"], { stdio: ["ignore", "pipe", "ignore"] });
      c.stdout.once("data", () => console.log("child " + c.pid));
      setInterval(() => {}, 1000);`;
    const result = await run(["node", "-e", script], { timeoutMs: 1500 });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("stopped because 1500ms were over");
    const pid = Number(/child (\d+)/.exec(result.text)?.[1]);
    expect(pid).toBeGreaterThan(1);
    // init may take a moment to collect it.
    await expect
      .poll(() => {
        try {
          return process.kill(pid, 0);
        } catch {
          return false;
        }
      })
      .toBe(false);
  });

  it("stops the program when the run is stopped", async () => {
    const controller = new AbortController();
    const script = "setInterval(() => {}, 1000)";
    const running = run(["node", "-e", script], {}, controller.signal);
    controller.abort();
    expect((await running).text).toContain("the run was stopped");
  });

  it("drops output past its limit and says how much", async () => {
    const script = "process.stdout.write('x'.repeat(300000))";
    const result = await run(["node", "-e", script], { outputBytes: 1000 });
    expect(result.text).toContain("[299000 more bytes were dropped.]");
    expect(result.text.length).toBeLessThan(1200);
  });

  it("refuses a list with a program that is not there or not absolute", () => {
    for (const file of ["/no/such/program", "echo", cwd]) {
      expect(() => command({ allow: [{ name: "x", file }] })).toThrow();
    }
  });
});
