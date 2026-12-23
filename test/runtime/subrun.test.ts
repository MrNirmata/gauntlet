import { describe, expect, it } from "vitest";
import { ScriptedModel } from "../../src/models/index.ts";
import {
  type AgentToolOptions,
  agentTool,
  type RunLimits,
  type Tool,
} from "../../src/runtime/index.ts";
import {
  allow,
  byStep,
  calls,
  makeAgent,
  makeTool,
  NO_LIMITS,
  ok,
  resultsOf,
  within,
  world,
} from "./support.ts";

const usage = { inputTokens: 100, outputTokens: 10, cachedInputTokens: 0 };

function helper(
  tools: readonly Tool[],
  more: Partial<AgentToolOptions["agent"]> = {},
): Tool {
  return agentTool({
    name: "delegate",
    description: "asks a helper",
    agent: {
      name: "helper",
      model: byStep([{ text: "helped" }]),
      tools,
      limits: NO_LIMITS,
      ...more,
    },
  });
}

const delegate = calls({ name: "delegate", args: { task: "help me" } });
const work = makeTool("work", () => ok("x"));

const endless = () => {
  let made = 0;
  return new ScriptedModel(
    () => {
      made += 1;
      return { ...calls({ name: "work", args: { made } }), usage };
    },
    { cost: () => 0.1 },
  );
};

describe("a sub-run", () => {
  it("gets the task and gives back its last words", async () => {
    const { runtime } = world();
    const run = await runtime.run(makeAgent([delegate], [helper([])]), "go");
    expect(resultsOf(run)[0]?.text).toBe("helped");
    const child = await runtime.snapshot(`${run.runId}-1.1`);
    expect(child.spec).toMatchObject({ agent: "helper", input: "help me" });
    expect(run.steps).toBe(3);
  });

  it("cannot use up more than its parent has left, and what it uses counts", async () => {
    const limits: RunLimits = {
      ...NO_LIMITS,
      maxSteps: 6,
      maxCostUsd: 0.45,
      maxToolCalls: 50,
    };
    const { runtime } = world();
    const child = helper([work], { model: endless() });
    const run = await runtime.run(
      makeAgent([delegate, delegate], [work, child], { limits }),
      "go",
    );
    const inner = await runtime.snapshot(`${run.runId}-1.1`);
    // 0.1 for each request, and 0.45 to spend.
    expect(inner).toMatchObject({ stop: "cost-limit", steps: 4 });
    expect(run.costUsd).toBeCloseTo(0.4);
    expect(run.toolCalls).toBe(1 + inner.toolCalls + 1);
    expect(run.steps).toBeLessThanOrEqual(6);
    expect(resultsOf(run)[0]?.text).toContain("ended without an answer");
  });

  it("has its own limits when they are narrower", async () => {
    const { runtime } = world();
    const child = helper([work], {
      model: endless(),
      limits: { ...NO_LIMITS, maxSteps: 2 },
    });
    const run = await runtime.run(makeAgent([delegate], [work, child]), "go");
    expect((await runtime.snapshot(`${run.runId}-1.1`)).stop).toBe(
      "step-limit",
    );
    expect(run.status).toBe("completed");
  });

  it("is refused a tool that its parent does not have", () => {
    const secret = makeTool("secret", () => ok("x"));
    const { runtime } = world();
    return expect(
      runtime.run(makeAgent([], [helper([secret])]), "go"),
    ).rejects.toThrow("does not");
  });

  it("asks the authorizer of the parent, and starts with the taint of the parent", async () => {
    const { runtime } = world();
    const asked: string[] = [];
    const page = makeTool("page", () => ok("x", { untrusted: true }));
    const child = helper([work], {
      model: byStep([calls({ name: "work", args: {} })]),
    });
    await runtime.run(
      makeAgent(
        [calls({ name: "page", args: {} }), delegate],
        [page, work, child],
        {
          authorize: ({ tool, taint }) => {
            asked.push(`${tool} ${taint}`);
            return allow();
          },
        },
      ),
      "go",
    );
    expect(asked).toEqual([
      "page trusted",
      "delegate untrusted",
      "work untrusted",
    ]);
  });

  it("does not go deeper than it may", async () => {
    // Each agent starts the next one, and there are four.
    let inner: Tool | undefined;
    const names = ["d4", "d3", "d2", "d1"];
    const tools: Tool[] = [];
    for (const name of names) {
      inner = agentTool({
        name,
        description: name,
        agent: {
          name,
          model: byStep(
            inner
              ? [calls({ name: inner.spec.name, args: { task: "on" } })]
              : [],
          ),
          tools: [...tools],
          limits: NO_LIMITS,
        },
      });
      tools.push(inner);
    }
    const { runtime } = world({ maxDepth: 2 });
    const run = await runtime.run(
      makeAgent([calls({ name: "d1", args: { task: "on" } })], tools),
      "go",
    );
    expect(run.status).toBe("completed");
    expect(runtime.list()).toHaveLength(3);
    const last = await runtime.snapshot(`${run.runId}-1.1-1.1`);
    expect(resultsOf(last)[0]?.text).toContain("2 deep");
  });

  it("is cancelled with its parent, and its tool hears of it", async () => {
    const { runtime, clock } = world();
    let stopped = false;
    const slow = makeTool(
      "slow",
      (_, { signal }) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            stopped = true;
            resolve(ok("part"));
          });
        }),
      { effect: "write" },
    );
    const child = helper([slow], {
      model: byStep([calls({ name: "slow", args: {} })]),
    });
    const agent = makeAgent([delegate], [slow, child]);
    const runId = await runtime.start(agent, "go");
    const running = runtime.drive(agent, runId);
    await clock.advance(100);
    await runtime.cancel(runId, { by: "ana" });
    const { run } = await within(clock, running, 100);
    expect(stopped).toBe(true);
    expect(run.status).toBe("cancelled");
    expect((await runtime.snapshot(`${runId}-1.1`)).status).toBe("cancelled");
  });

  it("that waits for a person makes its parent wait, and both go on", async () => {
    const { runtime } = world();
    let sent = 0;
    const send = makeTool(
      "send",
      () => {
        sent += 1;
        return ok("sent");
      },
      { effect: "write" },
    );
    const child = helper([send], {
      model: byStep([calls({ name: "send", args: {} }), { text: "helped" }]),
    });
    const agent = makeAgent([delegate], [send, child], {
      authorize: ({ tool }) => allow(tool === "send" ? { effect: "ask" } : {}),
    });
    const run = await runtime.run(agent, "go");
    expect(run.status).toBe("waiting");
    const childId = `${run.runId}-1.1`;
    const inner = await runtime.state(childId);
    await runtime.answerApproval(childId, {
      approval: inner.calls[0]?.approval?.id ?? "",
      verdict: "approve",
      by: "ana",
    });
    const { run: after } = await runtime.drive(agent, run.runId);
    expect(after.status).toBe("completed");
    expect(resultsOf(after)[0]?.text).toBe("helped");
    expect(sent).toBe(1);
  });
});
