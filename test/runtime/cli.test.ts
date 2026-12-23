import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { systemClock } from "../../src/base/clock.ts";
import { findCommand, runCommand } from "../../src/base/command.ts";
import { silentLogger } from "../../src/base/log.ts";
import { openFileJournal } from "../../src/journal/index.ts";
import { commands } from "../../src/runtime/cli.ts";
import { Inbox } from "../../src/runtime/inbox.ts";
import { createRuntime, Queue } from "../../src/runtime/index.ts";
import { tempDir } from "./temp-dir.ts";

let cwd: string;
beforeEach(() => {
  cwd = tempDir();
  mkdirSync(path.join(cwd, "work"));
  writeFileSync(path.join(cwd, "work", "todo.txt"), "[ ] water\n");
});

const example = {
  name: "notes",
  model: {
    script: [
      { calls: [{ name: "read_file", args: { path: "todo.txt" } }] },
      {
        text: "I cross it off.",
        calls: [
          {
            name: "edit_file",
            args: { path: "todo.txt", old: "[ ]", new: "[x]" },
          },
        ],
      },
      { text: "Up to date." },
    ],
  },
  tools: { files: { workspace: "work", write: true } },
  limits: { steps: 9, time: "5m" },
};

function write(name: string, value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  writeFileSync(path.join(cwd, name), text);
  return name;
}

async function gauntlet(...argv: string[]) {
  const command = findCommand(commands, ["agent", ...argv]);
  if (!command) throw new Error(`no command ${argv[0]}`);
  let out = "";
  let err = "";
  const code = await runCommand(command, ["agent", ...argv], {
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    cwd,
    env: { USER: "ana" },
    signal: new AbortController().signal,
  });
  return { code, out, err };
}

const todo = (): string =>
  readFileSync(path.join(cwd, "work", "todo.txt"), "utf8");

async function approvalOf(run: string): Promise<string> {
  const { out } = await gauntlet("show", run, "--json");
  const id = JSON.parse(out).open[0]?.approval?.id;
  expect(id).toMatch(/^apr_/);
  return id;
}

describe("gauntlet agent", () => {
  it("runs up to the question, takes the answer, and goes on in a new process", async () => {
    const file = write("agent.json", example);
    const first = await gauntlet("run", file, "Cross it off", "--id", "r1");
    expect(first.code).toBe(1);
    expect(first.out).toContain("run r1 is waiting");
    expect(todo()).toBe("[ ] water\n");

    const shown = await gauntlet("show", "r1");
    expect(shown.code).toBe(0);
    expect(shown.out).toContain("Cross it off");
    expect(shown.out).toContain("waiting for a person");
    const approval = await approvalOf("r1");
    expect(shown.out).toContain(`gauntlet agent approve r1 ${approval}`);

    expect((await gauntlet("approve", "r1", approval)).code).toBe(0);
    expect((await gauntlet("approve", "r1", approval)).code).toBe(2);
    const second = await gauntlet("resume", file, "r1", "--json");
    expect(second.code).toBe(0);
    expect(JSON.parse(second.out)).toMatchObject({
      status: "completed",
      output: "Up to date.",
      costUsd: 0,
    });
    expect(todo()).toBe("[x] water\n");

    const replay = await gauntlet("replay", "r1");
    expect(replay.out).toContain("ana says approve");
    const { run, timeline } = JSON.parse(
      (await gauntlet("replay", "r1", "--json")).out,
    );
    expect(run.status).toBe("completed");
    expect(timeline.at(-1).type).toBe("run.ended");
    // The ids in the transcript are the ones of the records.
    const after = (await gauntlet("show", "r1")).out;
    expect(after).toMatch(/call 2\.1 {2}edit_file/);
    expect(after).toMatch(/2\.1 result of edit_file/);

    const { runs } = JSON.parse((await gauntlet("list", "--json")).out);
    expect(runs).toHaveLength(1);
    // Asking for the same run again finds it.
    const again = await gauntlet("run", file, "Cross it off", "--id", "r1");
    expect(again.code).toBe(0);
  });

  it("does not let what a file says act on the terminal", async () => {
    writeFileSync(path.join(cwd, "work", "todo.txt"), "[ ] \u001b[2J\u202e\n");
    await gauntlet("run", write("agent.json", example), "x", "--id", "r1");
    for (const [command, more] of [
      ["show", []],
      ["show", ["--json"]],
      ["replay", ["--json"]],
    ] as const) {
      const { out } = await gauntlet(command, "r1", ...more);
      expect(out).toContain("\\u001b[2J");
      expect(out).not.toContain("\u001b");
      expect(out).not.toContain("\u202e");
    }
  });

  it("puts work in the queue, does it, and says what it gave up", async () => {
    const file = write("agent.json", {
      ...example,
      model: { script: [{ text: "hi" }] },
    });
    await gauntlet("add", "notes", "one", "--key", "k");
    const again = await gauntlet("add", "notes", "one", "--key", "k");
    expect(again.code).toBe(2);
    const done = await gauntlet("worker", file, "--until-idle");
    expect(done).toMatchObject({
      code: 0,
      out: "0 left in the queue, 0 given up\n",
    });
    await gauntlet("add", "nobody", "two");
    const dead = await gauntlet("worker", file, "--until-idle", "--json");
    expect(dead.code).toBe(1);
    expect(JSON.parse(dead.out).dead[0].why).toBe("there is no agent nobody");
  });

  it("answers 2 for a run, a state, or a file that is not there", async () => {
    expect((await gauntlet("list")).code).toBe(2);
    expect((await gauntlet("cancel", "r1")).code).toBe(2);
    // Asking does not make a journal.
    expect(readdirSync(cwd)).toEqual(["work"]);
    const file = write("agent.json", example);
    await gauntlet("run", file, "x", "--id", "r1");
    for (const argv of [
      ["show", "r2"],
      ["cancel", "r2"],
      ["resume", file, "r2"],
      ["approve", "r1", "apr_0"],
      ["resume", "none.json", "r1"],
    ]) {
      expect((await gauntlet(...argv)).code, argv.join(" ")).toBe(2);
    }
  });

  it("cancels a run that waits", async () => {
    await gauntlet("run", write("agent.json", example), "x", "--id", "r1");
    const { out } = await gauntlet("cancel", "r1", "--reason", "enough");
    expect(out).toBe("run r1 is cancelled\n");
    expect(todo()).toBe("[ ] water\n");
    expect((await gauntlet("show", "r1")).out).toContain("enough");
  });

  it("reaches a run through the process that holds the journal", async () => {
    const file = write("agent.json", example);
    await gauntlet("run", file, "x", "--id", "r1");
    const approval = await approvalOf("r1");
    const state = path.join(cwd, ".gauntlet", "agent");
    const journal = await openFileJournal(path.join(state, "journal"), {
      logger: silentLogger,
    });
    const runtime = createRuntime({ journal });
    const queue = await Queue.open(journal, systemClock);
    const over = new AbortController();
    const inbox = new Inbox(path.join(state, "inbox"), systemClock);
    const serving = inbox.serve({ runtime, queue }, over.signal);
    try {
      const said = await gauntlet("approve", "r1", approval, "--by", "bo");
      expect(said).toMatchObject({ code: 0, out: `approved ${approval}\n` });
      const [call] = (await runtime.state("r1")).calls;
      expect(call).toMatchObject({ phase: "approved", approval: { by: "bo" } });
      // A no is passed on as well.
      const twice = await gauntlet("approve", "r1", approval);
      expect(twice.code).toBe(2);
      expect(twice.err).toContain("answered before");
      expect(readdirSync(path.join(state, "inbox"))).toEqual([]);
    } finally {
      over.abort();
      await serving;
      await journal.close();
    }
  });
});

describe("the inbox", () => {
  const office = async () => {
    const journal = await openFileJournal(path.join(cwd, "journal"), {
      logger: silentLogger,
    });
    const runtime = createRuntime({ journal });
    const queue = await Queue.open(journal, systemClock);
    return { journal, runtime, queue };
  };

  it("answers a request that makes no sense and does the next one", async () => {
    const dir = path.join(cwd, "inbox");
    const desk = await office();
    const inbox = new Inbox(dir, systemClock);
    mkdirSync(dir, { mode: 0o700 });
    const bad = {
      "a.request.json": "{",
      "b.request.json": '{"type":"approval"}',
      "c.request.json": '{"type":"rm","runId":"x"}',
      "d.request.json": '{"type":"cancel","runId":"none","by":"ana"}',
    };
    for (const [name, text] of Object.entries(bad)) {
      writeFileSync(path.join(dir, name), text);
    }
    writeFileSync(
      path.join(dir, "e.request.json"),
      JSON.stringify({
        type: "add",
        agent: "a",
        input: "x",
        principal: "p",
        priority: 0,
      }),
    );
    await inbox.round(desk);
    const answers = readdirSync(dir).sort();
    expect(answers).toEqual(
      ["a", "b", "c", "d", "e"].map((name) => `${name}.result.json`),
    );
    const ok = answers.map(
      (name) => JSON.parse(readFileSync(path.join(dir, name), "utf8")).ok,
    );
    expect(ok).toEqual([false, false, false, false, true]);
    expect(desk.queue.items()).toHaveLength(1);
    await desk.journal.close();
  });

  it("is not used when others can write to it", async () => {
    const dir = path.join(cwd, "inbox");
    mkdirSync(dir);
    chmodSync(dir, 0o777);
    const inbox = new Inbox(dir, systemClock);
    const request = { type: "cancel", runId: "r", by: "ana" } as const;
    await expect(inbox.ask(request, 10)).rejects.toThrow("others can write");
  });

  it("takes a request back that nobody answers", async () => {
    const inbox = new Inbox(path.join(cwd, "inbox"), systemClock);
    const request = { type: "cancel", runId: "r", by: "ana" } as const;
    await expect(inbox.ask(request, 1)).rejects.toThrow("Nothing was done");
    expect(readdirSync(path.join(cwd, "inbox"))).toEqual([]);
  });
});

describe("the file of an agent", () => {
  const run = (value: unknown) => gauntlet("run", write("a.json", value), "x");

  it("is refused with the place of the mistake", async () => {
    for (const [change, why] of [
      [{ limits: { stepz: 1 } }, "stepz"],
      [{ limits: { time: 5 } }, "limits.time"],
      [{ tools: { files: { workspace: "none" } } }, "workspace"],
      [{ policy: "none.policy" }, "none.policy"],
      [{ model: "anthropic/x" }, "ANTHROPIC_API_KEY"],
      [
        { agents: { sub: { description: "d", model: "x", tools: ["nope"] } } },
        "nope",
      ],
      [
        {
          tools: {
            commands: { directory: ".", allow: { x: { file: "/none" } } },
          },
        },
        "/none",
      ],
    ] as const) {
      const { code, err } = await run({ ...example, ...change });
      expect(code, why).toBe(2);
      expect(err).toContain(why);
    }
  });

  it("holds the agent to its policy, and does not start with a broken one", async () => {
    write(
      "p.policy",
      'policy "p"\nrule everything { when true deny "never" }\n',
    );
    const denied = await run({ ...example, policy: "p.policy" });
    // The script goes on after the no, to its end.
    expect(denied).toMatchObject({ code: 0, out: "Up to date.\n" });
    expect(denied.err).toContain("denied by everything: never");
    expect(todo()).toBe("[ ] water\n");
    write("p.policy", "rule {");
    const broken = await run({ ...example, policy: "p.policy" });
    expect(broken.code).toBe(2);
    expect(broken.err).toContain("does not compile");
  });

  it("keeps the agent away from its own rules and records", async () => {
    write("p.policy", 'policy "p"\nrule everything { when true allow }\n');
    const files = { workspace: ".", write: true };
    const script = [
      ["write_file", { path: "p.policy", content: "x" }],
      ["write_file", { path: "a.json", content: "x" }],
      ["list", { path: ".gauntlet/agent/journal" }],
      ["write_file", { path: ".gauntlet/agent/inbox/a", content: "x" }],
    ].map(([name, args]) => ({ calls: [{ name, args }] }));
    const { out } = await gauntlet(
      "run",
      write("a.json", {
        ...example,
        model: { script },
        tools: { files },
        policy: "p.policy",
      }),
      "x",
      "--json",
    );
    const results = JSON.parse(out)
      .messages.flatMap((message: { content: unknown[] }) => message.content)
      .filter((part: { type: string }) => part.type === "tool-result");
    expect(results).toHaveLength(4);
    for (const { text } of results) expect(text).toMatch(/^Refused/);
    expect(readFileSync(path.join(cwd, "p.policy"), "utf8")).toContain("allow");
  });

  it("is what the examples are made of", async () => {
    const dir = path.resolve(import.meta.dirname, "../../examples/agents");
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(dir, name);
      const { code, err } = await gauntlet("run", file, "x", "--id", "e");
      // Up to the first change, which waits for a person.
      expect(code, err).toBe(1);
      expect(err).toContain("needs a person");
    }
  });
});
