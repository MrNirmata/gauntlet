import { describe, expect, it } from "vitest";
import { GauntletError } from "../../src/base/errors.ts";
import { Prng } from "../../src/base/prng.ts";
import { type CompiledSchema, compileSchema } from "../../src/base/schema.ts";
import {
  FaultyModel,
  type Message,
  type ModelClient,
  type ModelRequest,
  ScriptedModel,
} from "../../src/models/index.ts";
import type { Agent, RunLimits } from "../../src/runtime/index.ts";
import {
  allow,
  byStep,
  calls,
  dataOf,
  makeAgent,
  makeTool,
  NO_LIMITS,
  ok,
  resultsOf,
  within,
  world,
} from "./support.ts";

const schema = {
  type: "object",
  properties: { n: { type: "integer" }, s: { type: "string" } },
  required: ["n"],
  additionalProperties: false,
};

const spying = () => {
  const seen: unknown[] = [];
  const tool = makeTool(
    "count",
    (args) => {
      seen.push(args);
      return ok(`${seen.length}`);
    },
    { schema },
  );
  return { seen, tool };
};

// Every call has its one result, right behind it and in the same order.
function checkPairs(messages: readonly Message[]): void {
  for (const [index, message] of messages.entries()) {
    if (message.role !== "assistant") continue;
    const asked = message.content.flatMap((part) =>
      part.type === "tool-call" ? [part.id] : [],
    );
    if (asked.length === 0) continue;
    const next = messages[index + 1];
    const answered = next?.content.flatMap((part) =>
      part.type === "tool-result" ? [part.id] : [],
    );
    expect(answered).toEqual(asked);
  }
}

describe("a call that is not right", () => {
  it.each([
    ["an unknown tool", "cuont", "{}", "no tool"],
    ["an inherited name", "constructor", "{}", "no tool"],
    ["another inherited name", "__proto__", "{}", "no tool"],
    ["a key twice", "count", '{"n":1,"n":2}', "duplicate key"],
    ["text that breaks off", "count", '{"n":1', "could not be read"],
    ["a comma too many", "count", '{"n":1,}', "could not be read"],
    ["the wrong type", "count", '{"n":"1"}', "n"],
    ["a missing argument", "count", '{"s":"x"}', "n"],
    ["an argument nobody knows", "count", '{"n":1,"m":2}', "m"],
    ["a list", "count", "[1]", "object"],
    ["no arguments at all", "count", "", "are empty"],
  ])(
    "with %s goes back to the model and does not run",
    async (_, name, args, why) => {
      const { seen, tool } = spying();
      const { runtime } = world();
      const run = await runtime.run(
        makeAgent([calls({ name, args })], [tool]),
        "go",
      );
      expect(seen).toEqual([]);
      const [result] = resultsOf(run);
      expect(result?.isError).toBe(true);
      expect(result?.text).toMatch(/^Not run/);
      expect(result?.text).toContain(why);
      expect(run.status).toBe("completed");
      expect(run.toolCalls).toBe(0);
    },
  );

  it("does not run when the response was cut off, whole as it may look", async () => {
    const { seen, tool } = spying();
    const { runtime } = world();
    const cut = {
      ...calls({ name: "count", args: { n: 1 } }),
      stop: "length" as const,
    };
    const run = await runtime.run(makeAgent([cut], [tool]), "go");
    expect(seen).toEqual([]);
    expect(resultsOf(run)[0]?.text).toContain("cut off");
  });

  it("never runs with arguments that differ from what a broken model sent", async () => {
    const compiled: CompiledSchema = compileSchema(schema);
    let injected = 0;
    let ran = 0;
    for (let seed = 0; seed < 300; seed += 1) {
      const { runtime } = world();
      const sent: string[] = [];
      const model = new FaultyModel(
        byStep([
          calls(
            { name: "count", args: { n: 1, s: "a" } },
            { name: "count", args: { n: 2 } },
          ),
          calls({ name: "count", args: { n: 3, s: "b" } }),
        ]),
        {
          seed,
          rate: 0.7,
          onInject: () => {
            injected += 1;
          },
        },
      );
      const got: string[] = [];
      const tool = makeTool(
        "count",
        (args) => {
          got.push(JSON.stringify(args));
          expect(compiled.validate(args).ok, `seed ${seed}`).toBe(true);
          return ok("x");
        },
        { schema, effect: "write" },
      );
      const run = await runtime.run(makeAgent([], [tool], { model }), "go");
      for (const message of run.messages) {
        for (const part of message.content) {
          if (part.type === "tool-call") sent.push(part.rawArguments);
        }
      }
      ran += got.length;
      // Letter for letter one of the calls that were made.
      for (const args of got) expect(sent, `seed ${seed}`).toContain(args);
      expect(["completed", "failed"], `seed ${seed}`).toContain(run.status);
      checkPairs(run.messages);
    }
    expect(injected).toBeGreaterThan(200);
    expect(ran).toBeGreaterThan(200);
  });
});

describe("calls of one response", () => {
  it("run together when they read, and one by one when they do not", async () => {
    const log: string[] = [];
    const { runtime, clock } = world();
    const timed = (name: string, ms: number, effect: "read" | "write") =>
      makeTool(
        name,
        async () => {
          log.push(`+${name}`);
          await clock.sleep(ms);
          log.push(`-${name}`);
          return ok(name);
        },
        { effect },
      );
    const agent = makeAgent(
      [calls(...["a", "b", "w", "v", "c"].map((name) => ({ name, args: {} })))],
      [
        timed("a", 300, "read"),
        timed("b", 100, "read"),
        timed("w", 100, "write"),
        timed("v", 100, "write"),
        timed("c", 100, "read"),
      ],
    );
    const run = await within(clock, runtime.run(agent, "go"), 50);
    expect(log.join(" ")).toBe("+a +b -b -a +w -w +v -v +c -c");
    expect(resultsOf(run).map(({ text }) => text)).toEqual([
      "a",
      "b",
      "w",
      "v",
      "c",
    ]);
  });

  it("carry the mark of untrusted content from the first result that has it", async () => {
    const { runtime } = world();
    const taints: string[] = [];
    const agent = makeAgent(
      [
        calls({ name: "own", args: {} }),
        calls({ name: "page", args: {} }, { name: "own", args: { n: 2 } }),
        calls({ name: "own", args: { n: 3 } }),
      ],
      [
        makeTool("own", () => ok("x"), { effect: "write" }),
        makeTool("page", () => ok("x", { untrusted: true })),
      ],
      {
        authorize: ({ taint }) => {
          taints.push(taint);
          return allow();
        },
      },
    );
    await runtime.run(agent, "go");
    expect(taints).toEqual(["trusted", "trusted", "untrusted", "untrusted"]);
  });
});

describe("a limit", () => {
  const usage = { inputTokens: 100, outputTokens: 50, cachedInputTokens: 0 };
  const busy = (
    limits: Partial<RunLimits>,
    model?: ModelClient,
    more: Partial<Agent> = {},
  ) => {
    let made = 0;
    let ran = 0;
    const own = new ScriptedModel(
      () => {
        made += 1;
        return { ...calls({ name: "step", args: { made } }), usage };
      },
      { cost: () => 0.25 },
    );
    const tool = makeTool("step", () => {
      ran += 1;
      return ok(`${ran}`);
    });
    const agent = makeAgent([], [tool], {
      model: model ?? own,
      limits: { ...NO_LIMITS, ...limits },
      ...more,
    });
    return { agent, counts: () => ({ made, ran }) };
  };

  it("on steps and on tool calls is reached exactly and not passed", async () => {
    for (const most of [1, 2, 7]) {
      const steps = busy({ maxSteps: most });
      const run = await world().runtime.run(steps.agent, "go");
      expect(run.stop).toBe("step-limit");
      expect(steps.counts()).toEqual({ made: most, ran: most });

      const tools = busy({ maxToolCalls: most });
      const other = await world().runtime.run(tools.agent, "go");
      expect(other.stop).toBe("tool-call-limit");
      expect(tools.counts()).toEqual({ made: most + 1, ran: most });
      checkPairs(other.messages);
    }
  });

  it("on tool calls counts the calls of one response before any of them starts", async () => {
    let ran = 0;
    const tool = makeTool("step", () => {
      ran += 1;
      return ok("x");
    });
    const many = [1, 2, 3, 4].map((n) => ({ name: "step", args: { n } }));
    const agent = makeAgent([calls(...many)], [tool], {
      limits: { ...NO_LIMITS, maxToolCalls: 3 },
    });
    const run = await world().runtime.run(agent, "go");
    expect(run.stop).toBe("tool-call-limit");
    expect(ran).toBeLessThanOrEqual(3);
  });

  it("on cost stops before the request that could pass it", async () => {
    // A request costs 0.25. Four of them are exactly a dollar.
    const exact = busy({ maxCostUsd: 1 });
    const run = await world().runtime.run(exact.agent, "go");
    expect(run.stop).toBe("cost-limit");
    expect(run.costUsd).toBe(1);
    expect(exact.counts().made).toBe(4);
    const under = busy({ maxCostUsd: 0.99 });
    expect((await world().runtime.run(under.agent, "go")).costUsd).toBe(0.75);
  });

  it("on cost does not take an unknown price for nothing", async () => {
    let asked = 0;
    const unknown = new ScriptedModel(
      () => {
        asked += 1;
        return { text: "x" };
      },
      { cost: () => undefined },
    );
    const limited = busy({ maxCostUsd: 5 }, unknown);
    const run = await world().runtime.run(limited.agent, "go");
    expect(run).toMatchObject({ status: "failed", stop: "cost-limit" });
    expect(run.detail).toContain("is not known");
    expect(asked).toBe(0);
    // Without a limit it runs, and the cost is unknown and not 0.
    const free = await world().runtime.run(busy({}, unknown).agent, "go");
    expect(free.status).toBe("completed");
    expect(free.costUsd).toBeUndefined();
  });

  it("on output tokens is handed to the model as the length of the answer", async () => {
    const asked: number[] = [];
    const model = new ScriptedModel((request) => {
      asked.push(request.maxOutputTokens ?? 0);
      return {
        ...calls({ name: "step", args: { n: asked.length } }),
        usage: { ...usage, outputTokens: 40 },
      };
    });
    const { agent } = busy({ maxOutputTokens: 100 }, model, {
      maxOutputTokens: 60,
    });
    const run = await world().runtime.run(agent, "go");
    expect(asked).toEqual([60, 60, 20]);
    expect(run.stop).toBe("token-limit");
  });

  it("on time holds over a restart and does not count the wait for a person", async () => {
    const { clock, journal, runtime } = world();
    const tool = makeTool("send", () => ok("sent"), { effect: "write" });
    const make = (maxWallMs: number) =>
      makeAgent([calls({ name: "send", args: {} }), { text: "done" }], [tool], {
        authorize: () => allow({ effect: "ask" }),
        limits: { ...NO_LIMITS, maxWallMs },
      });
    const agent = make(60_000);
    const { runId } = await runtime.run(agent, "go");
    await clock.advance(10 * 3_600_000);
    const state = await runtime.state(runId);
    await runtime.answerApproval(runId, {
      approval: state.calls[0]?.approval?.id ?? "",
      verdict: "approve",
      by: "ana",
    });
    const { run } = await world({ clock, journal }).runtime.drive(agent, runId);
    expect(run.status).toBe("completed");

    // The time a run is left alone counts.
    const stopped = await runtime.run(agent, "go", {
      drain: AbortSignal.abort(),
    });
    expect(stopped.status).toBe("queued");
    await clock.advance(60_000);
    const late = await runtime.drive(agent, stopped.runId);
    expect(late.run.stop).toBe("time-limit");
  });
});

describe("a loop", () => {
  const cycle = (names: readonly string[], text: (n: number) => string) => {
    let ran = 0;
    const tools = [...new Set(names)].map((name) =>
      makeTool(name, () => {
        ran += 1;
        return ok(text(ran));
      }),
    );
    const model = new ScriptedModel((request) => {
      const step = Number(request.metadata?.step);
      const name = names[(step - 1) % names.length] ?? "";
      return calls({ name, args: {} });
    });
    return makeAgent([], tools, {
      model,
      limits: { ...NO_LIMITS, maxSteps: 12 },
    });
  };

  it("ends the run when the same calls get the same results", async () => {
    const same = await world().runtime.run(
      cycle(["a"], () => "x"),
      "go",
    );
    expect(same).toMatchObject({ stop: "loop", steps: 3 });
    const pair = await world().runtime.run(
      cycle(["a", "b"], () => "x"),
      "go",
    );
    expect(pair).toMatchObject({ stop: "loop", steps: 4 });
  });

  it("is not one when the results change", async () => {
    const run = await world().runtime.run(cycle(["a"], String), "go");
    expect(run.stop).toBe("step-limit");
  });
});

describe("the context", () => {
  it("shows the start of a long result and hands out the rest", async () => {
    const text = Array.from({ length: 3000 }, (_, n) => `line ${n}\n`).join("");
    const { runtime } = world();
    const model = new ScriptedModel((request) => {
      const last = request.messages.at(-1)?.content[0];
      if (last?.type !== "tool-result")
        return calls({ name: "dump", args: {} });
      const next =
        /"offset":(\d+)/.exec(last.text) ?? /to (\d+) of/.exec(last.text);
      const offset = Number(next?.[1]);
      return offset < text.length
        ? calls({ name: "read_result", args: { call: "1.1", offset } })
        : { text: "done" };
    });
    const agent = makeAgent([], [makeTool("dump", () => ok(text))], {
      model,
      resultChars: 5000,
    });
    const run = await runtime.run(agent, "go");
    expect(run.status).toBe("completed");
    const [first, ...rest] = resultsOf(run);
    expect(first?.text.length).toBeLessThan(5400);
    const parts = [first, ...rest].map(
      (part) => part?.text.replace(/\n\[[^\]]*\]$/, "") ?? "",
    );
    expect(parts.join("")).toBe(text);
  });

  it("is summarized when it is too long, and stays a conversation", async () => {
    const { runtime, journal } = world();
    const requests: ModelRequest[] = [];
    const model = new ScriptedModel((request) => {
      requests.push(request);
      if (request.metadata?.summary) return { text: "we did things" };
      const step = Number(request.metadata?.step);
      return step <= 12
        ? {
            ...calls(
              { name: "read", args: { step } },
              { name: "read", args: {} },
            ),
            usage: {
              inputTokens: Math.ceil(
                JSON.stringify(request.messages).length / 3,
              ),
              outputTokens: 20,
              cachedInputTokens: 0,
            },
          }
        : { text: "done" };
    });
    let n = 0;
    const read = makeTool("read", () => {
      n += 1;
      return ok(`${n} ${"x".repeat(900)}`);
    });
    const agent = makeAgent([], [read], { model, contextTokens: 3000 });
    const run = await runtime.run(agent, "the task");
    expect(run).toMatchObject({ status: "completed", steps: 13 });
    const cuts = await dataOf(journal, run.runId, "context.compacted");
    expect(cuts.length).toBeGreaterThan(1);
    for (const request of requests) {
      checkPairs(request.messages);
      if (request.metadata?.summary) continue;
      const task = request.messages[1]?.content[0];
      expect(task).toEqual({ type: "text", text: "the task" });
    }
    expect(JSON.stringify(run.messages)).toContain("we did things");
  });
});

describe("a model that does not answer", () => {
  const failing = (times: number, retryable: boolean) => {
    let made = 0;
    return new ScriptedModel(() => {
      made += 1;
      if (made <= times) {
        throw new GauntletError("unavailable", "busy", { retryable });
      }
      return { text: "at last" };
    });
  };

  it("is asked again after a pause, and not for ever", async () => {
    const { runtime, clock } = world();
    const agent = makeAgent([], [], { model: failing(2, true) });
    const run = await within(clock, runtime.run(agent, "go"), 1000);
    expect(run.output).toBe("at last");
    expect(run.steps).toBe(1);
    const lost = makeAgent([], [], { model: failing(99, true) });
    const other = await within(clock, runtime.run(lost, "go"), 1000);
    expect(other.stop).toBe("model-error");
    const wrong = makeAgent([], [], { model: failing(1, false) });
    expect((await runtime.run(wrong, "go")).stop).toBe("model-error");
  });
});

describe("a run that is cancelled", () => {
  it("stops the tool and keeps what it hands in on the way out", async () => {
    const { runtime, clock } = world();
    const tool = makeTool(
      "slow",
      (_, { signal }) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve(ok("half of it")));
        }),
      { effect: "write" },
    );
    const agent = makeAgent([calls({ name: "slow", args: {} })], [tool]);
    const runId = await runtime.start(agent, "go");
    const running = runtime.drive(agent, runId);
    await clock.advance(100);
    await runtime.cancel(runId, { by: "ana", reason: "enough" });
    const { run } = await within(clock, running, 100);
    expect(run).toMatchObject({ status: "cancelled", stop: "cancelled" });
    expect(run.detail).toContain("enough");
    expect(resultsOf(run)[0]).toMatchObject({
      text: "half of it",
      isError: false,
    });
  });

  it("does not wait longer than the cleanup time for a tool that does not listen", async () => {
    const { runtime, clock } = world({ cleanupMs: 2000 });
    const tool = makeTool("deaf", () => new Promise(() => {}), {
      effect: "write",
    });
    const agent = makeAgent([calls({ name: "deaf", args: {} })], [tool]);
    const cancel = new AbortController();
    const from = clock.now();
    const running = runtime.run(agent, "go", { cancel: cancel.signal });
    await clock.advance(100);
    cancel.abort();
    const run = await within(clock, running, 100);
    expect(run.status).toBe("cancelled");
    expect(clock.now() - from).toBeLessThanOrEqual(2300);
    // It does not claim that nothing happened.
    expect(resultsOf(run)[0]?.text).toContain("may have taken effect");
    checkPairs(run.messages);
  });

  it("stops the model and does not run the calls of the broken stream", async () => {
    const { seen, tool } = spying();
    const { runtime, clock } = world();
    let stopped = false;
    const model: ModelClient = {
      id: "slow/model",
      cost: () => 0,
      generate: () => Promise.reject(new Error("unused")),
      async *stream(_, signal) {
        yield { type: "text", text: "I will now " };
        await new Promise((_, reject) => {
          signal?.addEventListener("abort", () => {
            stopped = true;
            reject(new GauntletError("cancelled", "aborted"));
          });
        });
      },
    };
    const agent = makeAgent([], [tool], { model });
    const cancel = new AbortController();
    const running = runtime.run(agent, "go", { cancel: cancel.signal });
    await clock.advance(100);
    cancel.abort();
    const run = await within(clock, running, 100);
    expect(run.status).toBe("cancelled");
    expect(stopped).toBe(true);
    expect(seen).toEqual([]);
  });

  it("while nobody drives it ends at once, and a call that waited does not run", async () => {
    const { runtime } = world();
    const { seen, tool } = spying();
    const agent = makeAgent(
      [calls({ name: "count", args: { n: 1 } })],
      [tool],
      {
        authorize: () => allow({ effect: "ask" }),
      },
    );
    const { runId } = await runtime.run(agent, "go");
    const run = await runtime.cancel(runId, { by: "ana" });
    expect(run.status).toBe("cancelled");
    expect((await runtime.drive(agent, runId)).run.status).toBe("cancelled");
    expect(seen).toEqual([]);
    checkPairs(run.messages);
  });
});

describe("a tool that fails", () => {
  it("is in doubt when it changes things and does not say that nothing happened", async () => {
    const run = async (error: Error) => {
      const { runtime } = world();
      const tool = makeTool(
        "send",
        () => {
          throw error;
        },
        { effect: "write", inDoubt: "halt" },
      );
      return runtime.run(
        makeAgent([calls({ name: "send", args: {} })], [tool]),
        "go",
      );
    };
    const unclear = await run(new Error("socket closed"));
    expect(unclear).toMatchObject({ status: "waiting", stop: "in-doubt" });
    const clear = await run(new GauntletError("denied", "no access"));
    expect(clear.status).toBe("completed");
    expect(resultsOf(clear)[0]?.text).toContain("no access");
  });

  it("that is started again and again is left to a person in the end", async () => {
    const { runtime } = world();
    let tried = 0;
    const tool = makeTool(
      "send",
      () => {
        tried += 1;
        throw new Error("socket closed");
      },
      { effect: "write", inDoubt: "retry" },
    );
    const run = await runtime.run(
      makeAgent([calls({ name: "send", args: {} })], [tool]),
      "go",
    );
    expect(run.status).toBe("waiting");
    expect(tried).toBe(4);
  });

  it("with something that is not a result does not break the run", async () => {
    for (const value of [
      undefined,
      null,
      "text",
      { text: 5 },
      { isError: 0 },
    ]) {
      const tool = makeTool("odd", () => value as never);
      const run = await world().runtime.run(
        makeAgent([calls({ name: "odd", args: {} })], [tool]),
        "go",
      );
      expect(run.status).toBe("completed");
      expect(resultsOf(run)[0]?.isError).toBe(true);
    }
  });
});

it("random programs of calls keep every call paired and every limit", async () => {
  for (let seed = 0; seed < 150; seed += 1) {
    const prng = new Prng(seed);
    const limits = {
      ...NO_LIMITS,
      maxSteps: 1 + prng.int(8),
      maxToolCalls: 1 + prng.int(10),
    };
    let ran = 0;
    const tools = (["read", "write"] as const).map((effect) =>
      makeTool(
        effect,
        () => {
          ran += 1;
          if (prng.chance(0.15)) throw new GauntletError("denied", "no");
          return ok(`${ran}`, { untrusted: prng.chance(0.2) });
        },
        { effect },
      ),
    );
    const model = new ScriptedModel(() =>
      prng.chance(0.1)
        ? { text: "done" }
        : calls(
            ...Array.from({ length: 1 + prng.int(5) }, () => ({
              name: prng.pick(["read", "write", "nothing"]),
              args: prng.chance(0.1) ? "{" : { n: prng.int(100) },
            })),
          ),
    );
    const { runtime, clock } = world();
    const agent = makeAgent([], tools, { model, limits });
    const run = await within(clock, runtime.run(agent, "go"), 100);
    expect(run.steps, `seed ${seed}`).toBeLessThanOrEqual(limits.maxSteps);
    expect(ran, `seed ${seed}`).toBeLessThanOrEqual(limits.maxToolCalls);
    expect(run.toolCalls, `seed ${seed}`).toBe(ran);
    checkPairs(run.messages);
  }
});
