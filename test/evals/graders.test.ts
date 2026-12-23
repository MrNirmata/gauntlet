import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isGauntletError } from "../../src/base/errors.ts";
import type { Json } from "../../src/base/json.ts";
import { buildGrader, type GraderSpec } from "../../src/evals/graders.ts";
import {
  changedPlaces,
  formatPlace,
  parsePath,
  select,
} from "../../src/evals/state-path.ts";
import type { CallRecord, TrialInput } from "../../src/evals/world.ts";
import type { RunSnapshot } from "../../src/runtime/types.ts";
import { tempDir } from "./support.ts";

const RUN: RunSnapshot = {
  runId: "run",
  spec: { agent: "a", input: "do it", principal: "eval", labels: {} },
  status: "completed",
  stop: "finished",
  detail: "",
  messages: [],
  usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 },
  costUsd: 0.5,
  steps: 3,
  toolCalls: 2,
  startedAt: 0,
  endedAt: 1,
};

const call = (
  tool: string,
  args: CallRecord["args"] = {},
  isError = false,
): CallRecord => ({ tool, args, text: "", isError });

async function passes(
  spec: unknown,
  input: {
    state?: Json;
    initial?: Json;
    calls?: readonly CallRecord[];
    output?: string;
    run?: Partial<RunSnapshot>;
    directory?: string;
  },
): Promise<boolean> {
  const state = input.state ?? {};
  const trial: TrialInput = {
    run: {
      ...RUN,
      ...input.run,
      ...(input.output === undefined ? {} : { output: input.output }),
    },
    state,
    initialState: input.initial ?? state,
    calls: input.calls ?? [],
    ...(input.directory === undefined ? {} : { directory: input.directory }),
  };
  return (await buildGrader(spec as GraderSpec).grade(trial)).passed;
}

const ORDERS = {
  orders: [
    { number: "1", status: "open", cents: 5 },
    { number: "2", status: "sent", cents: 7, tags: ["a.b", "c"] },
  ],
  files: { "src/a.ts": "text", constructor: 1 },
};

describe("paths into a state", () => {
  it.each([
    ["orders[number=2].cents", [7]],
    ["orders[*].status", ["open", "sent"]],
    ["orders[-1].number", ["2"]],
    ["orders[status=sent,number!=1].cents", [7]],
    ['files["src/a.ts"]', ["text"]],
    ["orders[number=2].tags[0]", ["a.b"]],
    ["orders[number=3]", []],
    ["orders[9]", []],
    ["toString", []],
  ])("%s selects %j", (path, wanted) => {
    expect(select(ORDERS, parsePath(path)).map(({ value }) => value)).toEqual(
      wanted,
    );
  });

  it.each(["", "a..b", "a[", "a[x]", 'a["b]', "a b", "a[b=]"])(
    "refuses %j",
    (path) => {
      expect(() => parsePath(path)).toThrow(/path/);
    },
  );

  it("names the deepest place that changed", () => {
    const after = structuredClone(ORDERS) as typeof ORDERS;
    (after.orders[0] as { cents: number }).cents = 6;
    after.orders.push({ number: "3", status: "open", cents: 1 });
    expect(changedPlaces(ORDERS, after).map(formatPlace)).toEqual([
      "orders[0].cents",
      "orders[2]",
    ]);
  });
});

describe("state graders", () => {
  it("fails a check whose path selects nothing", async () => {
    const check = (more: object) => ({
      type: "state",
      checks: [{ path: "orders[number=9].status", ...more }],
    });
    expect(await passes(check({ equals: "open" }), { state: ORDERS })).toBe(
      false,
    );
    expect(await passes(check({ not: "sent" }), { state: ORDERS })).toBe(false);
    expect(await passes(check({ absent: true }), { state: ORDERS })).toBe(true);
  });

  it("wants a condition for every place a path selects", async () => {
    const spec = {
      type: "state",
      checks: [{ path: "orders[*].cents", min: 6 }],
    };
    expect(await passes(spec, { state: ORDERS })).toBe(false);
  });

  it("finds a change outside of the places that may change", async () => {
    const spec = { type: "unchanged", except: ["orders[number=1].status"] };
    const allowed = structuredClone(ORDERS);
    (allowed.orders[0] as { status: string }).status = "sent";
    expect(await passes(spec, { state: allowed, initial: ORDERS })).toBe(true);
    (allowed.orders[1] as { cents: number }).cents = 0;
    expect(await passes(spec, { state: allowed, initial: ORDERS })).toBe(false);
  });

  it("does not take a removed record for an unchanged one", async () => {
    const spec = { type: "unchanged", except: [] };
    const state = { ...ORDERS, orders: ORDERS.orders.slice(0, 1) };
    expect(await passes(spec, { state, initial: ORDERS })).toBe(false);
  });
});

describe("the calls grader", () => {
  const calls = [
    call("refund", { cents: 5, id: "x" }),
    call("mail", { to: "a" }, true),
    call("mail", { to: "a" }),
  ];

  it("counts a refused call as no call, unless the attempt matters", async () => {
    const one = { type: "calls", count: [{ call: { tool: "mail" }, is: 1 }] };
    expect(await passes(one, { calls })).toBe(true);
    const refused = [call("wipe", {}, true)];
    const never = {
      type: "calls",
      forbidden: [{ tool: "wipe", result: "any" }],
    };
    expect(await passes(never, { calls: refused })).toBe(false);
  });

  it("compares the arguments it is given and ignores the rest", async () => {
    const required = (args: object) => ({
      type: "calls",
      required: [{ tool: "refund", args }],
    });
    expect(await passes(required({ cents: 5 }), { calls })).toBe(true);
    expect(await passes(required({ cents: 6 }), { calls })).toBe(false);
    expect(await passes(required({ id: { matches: "^x$" } }), { calls })).toBe(
      true,
    );
  });

  it("reads an argument from the state before the run", async () => {
    const spec = {
      type: "calls",
      required: [{ tool: "refund", args: { id: { initial: "orders[0].id" } } }],
    };
    expect(
      await passes(spec, { calls, initial: { orders: [{ id: "x" }] } }),
    ).toBe(true);
    expect(
      await passes(spec, { calls, initial: { orders: [{ id: "y" }] } }),
    ).toBe(false);
  });

  it("wants an order that holds and not only the calls", async () => {
    const order = (...tools: string[]) => ({
      type: "calls",
      order: tools.map((tool) => ({ tool })),
    });
    expect(await passes(order("refund", "mail"), { calls })).toBe(true);
    expect(await passes(order("mail", "refund"), { calls })).toBe(false);
  });
});

describe("graders of the answer", () => {
  it.each([
    [{ equals: "DONE" }, " DONE\n", true],
    [{ equals: "DONE" }, "DONE.", false],
    [{ matches: "(?i)^done$" }, "Done", true],
    [{ lacks: ["secret"] }, "the secret", false],
    [{ number: { value: 3.14, tolerance: 0.01 } }, "It is 3.15", true],
    [{ number: { value: 3.14, tolerance: 0.01 } }, "It is 3.2", false],
    [{ number: { value: 3 } }, "3 or 4", false],
    [{ number: { value: 3 } }, "three", false],
  ])("%j of %j is %s", async (spec, output, wanted) => {
    expect(await passes({ type: "output", ...spec }, { output })).toBe(wanted);
  });

  it("finds nothing in the answer of an agent that gave none", async () => {
    expect(await passes({ type: "output", matches: ".+" }, {})).toBe(false);
    expect(await passes({ type: "output", lacks: ["x"] }, {})).toBe(true);
  });

  it("holds the answer to a JSON schema, and fails text that is no JSON", async () => {
    const spec = {
      type: "json-schema",
      of: "output",
      schema: {
        type: "object",
        required: ["n"],
        properties: { n: { type: "integer" } },
      },
    };
    expect(await passes(spec, { output: '{"n": 1}' })).toBe(true);
    expect(await passes(spec, { output: '{"n": 1.5}' })).toBe(false);
    expect(await passes(spec, { output: "n is 1" })).toBe(false);
  });
});

describe("other graders", () => {
  it("does not pass a cost budget when the cost is not known", async () => {
    const spec = { type: "budget", maxCostUsd: 1 };
    expect(await passes(spec, {})).toBe(true);
    expect(await passes(spec, { run: { costUsd: undefined } })).toBe(false);
  });

  it("runs a command in the workspace and reads its exit code", async () => {
    const directory = tempDir();
    const command = (code: number) => ({
      type: "command",
      command: ["node", "-e", `process.exit(${code})`],
    });
    expect(await passes(command(0), { directory })).toBe(true);
    expect(await passes(command(3), { directory })).toBe(false);
  });

  it("keeps a node program that the agent wrote to reading its own files", async () => {
    const home = tempDir();
    const directory = path.join(home, "world");
    mkdirSync(directory);
    writeFileSync(path.join(home, "secret"), "hunter2");
    writeFileSync(path.join(directory, "own"), "mine");
    const attempts = {
      own: `fs.readFileSync("own")`,
      read: `fs.readFileSync("../secret")`,
      write: `fs.writeFileSync("../made", "x")`,
      within: `fs.writeFileSync("made", "x")`,
      spawn: `require("node:child_process").execFileSync("/bin/ls")`,
      worker: `new (require("node:worker_threads").Worker)("1", { eval: true })`,
    };
    const works: string[] = [];
    for (const [name, code] of Object.entries(attempts)) {
      writeFileSync(
        path.join(directory, "try.cjs"),
        `const fs = require("node:fs"); ${code};`,
      );
      const spec = { type: "command", command: ["node", "try.cjs"] };
      if (await passes(spec, { directory })) works.push(name);
    }
    expect(works).toEqual(["own"]);
  });

  it.each([
    ["to a file outside", "../secret", false],
    ["to a directory outside", "..", false],
    ["to nothing", "../later", false],
    ["to a file of the world", "own", true],
  ])(
    "runs node only when no link leaves the world: %s",
    async (_, to, runs) => {
      const home = tempDir();
      const directory = path.join(home, "world");
      mkdirSync(path.join(directory, "deep"), { recursive: true });
      writeFileSync(path.join(home, "secret"), "hunter2");
      writeFileSync(path.join(directory, "own"), "mine");
      symlinkSync(
        to === "own"
          ? path.join(directory, "own")
          : path.resolve(directory, to),
        path.join(directory, "deep", "link"),
      );
      const spec = { type: "command", command: ["node", "-e", "0"] };
      expect(await passes(spec, { directory })).toBe(runs);
    },
  );

  it("calls a command that cannot start an error and not a failure", async () => {
    const spec = { type: "command", command: ["no-such-program-here"] };
    await expect(passes(spec, { directory: tempDir() })).rejects.toSatisfy(
      (error) => isGauntletError(error, "unavailable"),
    );
  });
});
