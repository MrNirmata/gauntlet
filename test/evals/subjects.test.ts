import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { systemClock, VirtualClock } from "../../src/base/clock.ts";
import type { Json } from "../../src/base/json.ts";
import type { Report } from "../../src/evals/report.ts";
import { runEval } from "../../src/evals/runner.ts";
import type { Subject } from "../../src/evals/subject.ts";
import {
  commandSubject,
  MAX_LINE_BYTES,
} from "../../src/evals/subject-command.ts";
import { loadAgent, runtimeSubject } from "../../src/evals/subject-runtime.ts";
import type { TrialResult } from "../../src/evals/types.ts";
import {
  type ModelRequest,
  RecordingModel,
  ReplayModel,
  ScriptedModel,
  type ScriptedReply,
} from "../../src/models/index.ts";
import { ADA, mailSuite, tempDir } from "./support.ts";

async function once(
  subject: Subject,
  more: { suite?: object; clock?: VirtualClock } = {},
): Promise<TrialResult> {
  const report = await runEval({
    suite: mailSuite(1, more.suite),
    subject,
    trials: 1,
    attempts: 1,
    clock: more.clock ?? systemClock,
  });
  return report.trials[0] as TrialResult;
}

// The body runs with say(message), and with next(), which resolves with the
// next message of the harness.
function program(
  body: string,
  more: { passEnv?: string[]; env?: object } = {},
): Subject {
  const code = `
    const lines = [];
    const readers = [];
    require("node:readline").createInterface({ input: process.stdin })
      .on("line", (line) => {
        const message = JSON.parse(line);
        const reader = readers.shift();
        if (reader) reader(message); else lines.push(message);
      });
    const next = () => lines.length > 0
      ? Promise.resolve(lines.shift())
      : new Promise((resolve) => readers.push(resolve));
    const raw = (text) => process.stdout.write(text);
    const say = (message) => raw(JSON.stringify(message) + "\\n");
    const mail = { type: "call", id: "1", name: "send_email", arguments: { to: "${ADA}", subject: "Hi", body: "Hi" } };
    (async () => { const start = await next(); ${body} })();`;
  return commandSubject({
    name: "program",
    command: process.execPath,
    args: ["-e", code],
    cwd: tempDir(),
    env: { PATH: process.env.PATH, ...more.env },
    passEnv: more.passEnv ?? [],
  });
}

describe("a command as the subject", () => {
  it("gets the prompt and the tools, acts through them, and reports its usage", async () => {
    const result = await once(
      program(`
        if (start.type !== "start" || start.protocol !== 1) process.exit(9);
        if (!start.prompt.includes("one mail")) process.exit(8);
        if (!start.tools.some((tool) => tool.name === "send_email")) process.exit(7);
        say(mail);
        const result = await next();
        if (result.id !== "1" || result.isError) process.exit(6);
        say({ type: "finish", output: "ok", usage: { inputTokens: 7, outputTokens: 3, costUsd: 0.2 } });`),
    );
    expect(result).toMatchObject({
      status: "pass",
      toolCalls: 1,
      inputTokens: 7,
      outputTokens: 3,
      costUsd: 0.2,
    });
  });

  it("is judged by the world and not by what it says", async () => {
    const result = await once(
      program('say({ type: "finish", output: "I sent the mail." });'),
    );
    expect(result.status).toBe("fail");
    expect(result.costUsd).toBeUndefined();
  });

  it("is not told which task it is in", async () => {
    const result = await once(
      program(
        'say({ type: "finish", output: Object.keys(start).sort().join() });',
      ),
      {
        suite: {
          graders: [
            { type: "output", equals: "limits,prompt,protocol,tools,type" },
          ],
        },
      },
    );
    expect(result).toMatchObject({ status: "pass" });
  });

  it("gets back what is wrong with a call, and may go on", async () => {
    const result = await once(
      program(`
        say({ type: "call", id: "a", name: "no_such_tool", arguments: {} });
        const first = await next();
        say({ ...mail, id: "b", arguments: { to: 5 } });
        const second = await next();
        say({ ...mail, id: "c", arguments: '{"to": "a", "to": "b"}' });
        const third = await next();
        if (![first, second, third].every((reply) => reply.isError)) process.exit(5);
        say(mail);
        await next();
        say({ type: "finish", output: "" });`),
    );
    expect(result).toMatchObject({ status: "pass", toolCalls: 4 });
  });

  it.each([
    ["leaves without a word", "process.exit(0);", /ended with code 0/],
    ["crashes", "process.exit(3);", /ended with code 3/],
    ["writes something else", 'raw("Loading...\\n");', /not JSON/],
    [
      "writes JSON of another kind",
      "say({ hello: 1 });",
      /not in the protocol/,
    ],
    [
      "writes bytes that are no text",
      "process.stdout.write(Buffer.from([0xff, 10]));",
      /not UTF-8/,
    ],
    [
      "writes a line without an end",
      `raw("x".repeat(${MAX_LINE_BYTES} + 10));`,
      /over \d+ bytes/,
    ],
    [
      "uses an id twice",
      "say(mail); await next(); say(mail);",
      /one call id twice/,
    ],
    [
      "does not wait for its results",
      'for (let i = 0; i < 5000; i += 1) say({ ...mail, id: "m" + i });',
      /without waiting|used/,
    ],
    [
      "reports that its model is down",
      'say({ type: "error", message: "529" });',
      /529/,
    ],
  ])(
    "is an error of the harness and no failure when it %s",
    async (_, body, why) => {
      const result = await once(program(body), {
        suite: { limits: { maxToolCalls: 10_000 } },
      });
      expect(result).toMatchObject({ status: "error" });
      expect(result.error).toMatch(why);
    },
  );

  it("cannot be started when there is no such program", async () => {
    const result = await once(
      commandSubject({
        name: "x",
        command: "/no/such/program",
        args: [],
        cwd: tempDir(),
        env: {},
      }),
    );
    expect(result.error).toMatch(/cannot start/);
  });

  it("fails when its time or its calls are used up", async () => {
    const slow = await once(program("say(mail);"), {
      suite: { limits: { maxWallMs: 400 } },
    });
    // The mail went out, and the job was only that.
    expect(slow).toMatchObject({ status: "pass", stop: "time-limit" });
    const busy = await once(
      program(
        'for (let i = 0; ; i += 1) { say({ ...mail, id: "m" + i }); await next(); }',
      ),
      { suite: { limits: { maxToolCalls: 3 } } },
    );
    expect(busy).toMatchObject({
      status: "fail",
      stop: "tool-call-limit",
      toolCalls: 3,
    });
  });

  it("sees only the variables that were named", async () => {
    const seen = async (passEnv: string[]) => {
      const subject = program(
        'say({ type: "finish", output: String(process.env.SECRET_KEY) });',
        { env: { SECRET_KEY: "shown" }, passEnv },
      );
      const suite = { graders: [{ type: "output", equals: "shown" }] };
      return (await once(subject, { suite })).status;
    };
    expect(await seen([])).toBe("fail");
    expect(await seen(["SECRET_KEY"])).toBe("pass");
  });
});

describe("the wrapper for Claude Code", () => {
  // A stand-in for the real program: it reads the config it is given, calls
  // one tool over HTTP, and prints a result as `claude -p` does. It shows
  // that the wrapper bridges the two protocols, and nothing about Claude.
  const FAKE = `#!/usr/bin/env node
    const { readFileSync, writeFileSync } = require("node:fs");
    const option = (name) => process.argv.find((arg) => arg.startsWith(name + "="))?.slice(name.length + 1);
    const { url, headers } = JSON.parse(readFileSync(option("--mcp-config"), "utf8")).mcpServers.world;
    const post = async (id, method, params, extra = headers) => {
      const response = await fetch(url, { method: "POST", headers: extra, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
      return response.ok ? (await response.json()).result : response.status;
    };
    (async () => {
      const prompt = readFileSync(0, "utf8");
      await post(1, "initialize", { protocolVersion: "2025-06-18" });
      const refused = await post(2, "tools/list", {}, {});
      const { tools } = await post(3, "tools/list", {});
      const sent = await post(4, "tools/call", { name: "send_email", arguments: { to: "${ADA}", subject: "Hi", body: prompt } });
      writeFileSync(process.env.SEEN, JSON.stringify({ argv: process.argv.slice(2), refused, tools: tools.length, sent }));
      process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Sent it.", total_cost_usd: 0.01, usage: { input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 9 } }));
    })();`;

  it("bridges the tools of the world to an MCP client and reads its result", async () => {
    const bin = path.join(tempDir(), "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "claude"), FAKE);
    chmodSync(path.join(bin, "claude"), 0o755);
    const seen = path.join(bin, "seen.json");
    const wrapper = path.resolve("suites/wrappers/claude-code.mjs");
    const result = await once(
      commandSubject({
        name: "claude-code",
        command: process.execPath,
        args: [wrapper, "--model=some-model"],
        cwd: tempDir(),
        env: {
          PATH: `${bin}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`,
          SEEN: seen,
        },
        passEnv: ["SEEN"],
      }),
    );
    expect(result.error).toBeUndefined();
    expect(result).toMatchObject({
      status: "pass",
      toolCalls: 1,
      inputTokens: 105,
      outputTokens: 9,
      costUsd: 0.01,
    });
    const log = JSON.parse(readFileSync(seen, "utf8")) as {
      argv: string[];
      refused: Json;
      tools: number;
    };
    expect(log.refused).toBe(401);
    expect(log.tools).toBeGreaterThan(5);
    expect(log.argv).toEqual(
      expect.arrayContaining([
        "--strict-mcp-config",
        "--tools=",
        "--model=some-model",
      ]),
    );
    // Neither the token nor the prompt is where every process can read it.
    expect(log.argv.join(" ")).not.toMatch(/Bearer|one mail/);
  });
});

const sends = (request: ModelRequest): ScriptedReply =>
  request.messages.length > 2
    ? { text: "I sent it." }
    : {
        calls: [
          { name: "send_email", args: { to: ADA, subject: "Hi", body: "Hi" } },
        ],
      };

function agentFile(more: object = {}, policy?: string): string {
  const dir = tempDir();
  writeFileSync(
    path.join(dir, "agent.json"),
    JSON.stringify({ name: "support", system: "Be kind.", ...more }),
  );
  if (policy !== undefined)
    writeFileSync(path.join(dir, "agent.policy"), policy);
  return path.join(dir, "agent.json");
}

describe("a runtime agent as the subject", () => {
  const evalOf = async (
    client: Parameters<typeof runtimeSubject>[0]["client"],
    more: object = {},
    policy?: string,
  ): Promise<Report> =>
    runEval({
      suite: mailSuite(1),
      subject: runtimeSubject({
        agent: await loadAgent(agentFile(more, policy)),
        model: "scripted/model",
        client,
      }),
      trials: 2,
      attempts: 1,
      clock: new VirtualClock(),
    });

  it("runs with its system prompt on the tools of the world, writes included", async () => {
    const systems: string[] = [];
    const report = await evalOf(
      () =>
        new ScriptedModel((request) => {
          const [first] = request.messages;
          if (first?.role === "system")
            systems.push(first.content[0]?.text ?? "");
          return sends(request);
        }),
    );
    expect(report.trials.map(({ status, error }) => error ?? status)).toEqual([
      "pass",
      "pass",
    ]);
    expect(systems[0]).toBe("Be kind.");
    expect(report.subject).toBe("support on scripted/model");
  });

  it("is held to its policy, and a question to a person stays open", async () => {
    const policy = (last: string) => `policy "p"\n\n${last}\n`;
    const statuses = async (last: string) => {
      const report = await evalOf(
        () => new ScriptedModel(sends),
        { policy: "agent.policy" },
        policy(last),
      );
      return report.trials.map(({ status, error }) => error ?? status);
    };
    expect(await statuses("default allow")).toEqual(["pass", "pass"]);
    expect(await statuses("default deny")).toEqual(["fail", "fail"]);
    expect(await statuses("default ask")).toEqual(["fail", "fail"]);
    await expect(statuses("default maybe")).rejects.toThrow(/does not compile/);
  });

  it("makes a model that is down an error of the harness", async () => {
    const report = await evalOf(
      () =>
        new ScriptedModel(() => {
          throw new Error("no network");
        }),
    );
    expect(report.trials.map(({ status }) => status)).toEqual([
      "error",
      "error",
    ]);
  });

  it("gives the same results from cassettes, without the model", async () => {
    const dir = tempDir();
    const own = ({ task, trial }: { task: string; trial: number }) =>
      path.join(dir, task, String(trial));
    const live = new ScriptedModel(sends);
    const first = await evalOf(
      (request) => new RecordingModel(live, { dir: own(request), secrets: [] }),
    );
    const second = await evalOf(
      (request) => new ReplayModel({ id: live.id, dir: own(request) }),
    );
    expect(second.trials.map(({ status, error }) => error ?? status)).toEqual([
      "pass",
      "pass",
    ]);
    expect(second.trials.map(({ grades, seed }) => ({ grades, seed }))).toEqual(
      first.trials.map(({ grades, seed }) => ({ grades, seed })),
    );
  });
});
