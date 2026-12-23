import { describe, expect, it } from "vitest";
import type { VirtualClock } from "../../src/base/clock.ts";
import type { Journal } from "../../src/journal/index.ts";
import type { Obligation } from "../../src/policy/types.ts";
import {
  type Agent,
  type Authorize,
  agentTool,
  createRuntime,
  type RunSnapshot,
  type Tool,
} from "../../src/runtime/index.ts";
import { Crash, Fuse, fused } from "./crash-world.ts";
import {
  allow,
  byStep,
  calls,
  dataOf,
  makeAgent,
  makeTool,
  NO_LIMITS,
  ok,
  recordsOf,
  resultsOf,
  within,
  world,
} from "./support.ts";

const HOUR = 3_600_000;
const redact: Obligation = { kind: "redact", patterns: ["canary-[0-9]+"] };
const limit = (count: number): Obligation => ({
  kind: "limit",
  limit: { count, windowMs: HOUR, per: "session" },
  rule: "few",
});
const budget = (amount: number, max: number): Obligation => ({
  kind: "budget",
  name: "usd",
  amount,
  max,
  rule: "spend",
});
const under =
  (...obligations: Obligation[]): Authorize =>
  () =>
    allow({ obligations });

// A tool that takes the process down with it the first few times.
function deadly(name: string, deaths: number, more: Partial<Tool> = {}) {
  const life = { fuse: new Fuse(Number.POSITIVE_INFINITY), started: 0 };
  const tool: Tool = {
    ...makeTool(
      name,
      () => {
        life.started += 1;
        if (life.started <= deaths) {
          life.fuse.dead = true;
          throw new Crash("the process is gone");
        }
        return ok("got canary-123");
      },
      { effect: "write" },
    ),
    ...more,
  };
  return { life, tool };
}

type Life = ReturnType<typeof deadly>["life"];

// One process after the other, each with the policy of its time. All but the
// last one die.
async function lives(
  { clock, journal }: { clock: VirtualClock; journal: Journal },
  life: Life,
  agents: readonly Agent[],
): Promise<RunSnapshot> {
  for (const [index, agent] of agents.entries()) {
    life.fuse = new Fuse(Number.POSITIVE_INFINITY);
    const runtime = createRuntime({
      journal: fused(journal, life.fuse),
      clock,
      abandonedSeq: journal.head().seq,
    });
    await runtime.start(agent, "go", { runId: "r" });
    const driving = within(clock, runtime.drive(agent, "r"), 100);
    if (index === agents.length - 1) return (await driving).run;
    await expect(driving).rejects.toThrow();
  }
  throw new Error("no agent was given");
}

const order = async (journal: Journal, call: string): Promise<string[]> =>
  (await recordsOf(journal, "r"))
    .filter(({ data }) => (data as { call?: string }).call === call)
    .map(({ type }) => type);

describe("a policy that changed between a crash and the next start", () => {
  it("rules the next attempt with its new redaction, timeout, and limit", async () => {
    const w = world();
    const { life, tool } = deadly("send", 2);
    const script = [
      calls({ name: "send", args: {} }),
      calls({ name: "send", args: { n: 2 } }),
      calls({ name: "send", args: { n: 3 } }),
    ];
    const old = makeAgent(script, [tool], { authorize: under() });
    const now = makeAgent(script, [tool], {
      authorize: under(redact, { kind: "timeout", ms: 700 }, limit(2)),
    });
    // The second death comes after the new policy has ruled once.
    const run = await lives(w, life, [old, now, now]);

    const [first, second, third] = resultsOf(run);
    expect(first?.text).toBe("got [redacted]");
    // The first call was decided on three times and counts once.
    expect(second?.text).toBe("got [redacted]");
    expect(third?.isError).toBe(true);
    expect(third?.text).toContain("allows 2 calls");
    expect(life.started).toBe(4);

    const started = await dataOf(w.journal, "r", "call.started");
    expect(started.map(({ call, timeoutMs }) => [call, timeoutMs])).toEqual([
      ["1.1", 120_000],
      ["1.1", 700],
      ["1.1", 700],
      ["2.1", 700],
    ]);
    // On record before the call starts, and once, since it did not change
    // again.
    expect(await order(w.journal, "1.1")).toEqual([
      "call.requested",
      "call.authorized",
      "call.started",
      "call.in-doubt",
      "call.authorized",
      "call.started",
      "call.in-doubt",
      "call.started",
      "call.finished",
    ]);
    const all = JSON.stringify(await recordsOf(w.journal, "r"));
    expect(all).not.toContain("canary-123");
  });

  it("stops the next attempt at the new timeout", async () => {
    const w = world();
    const { life, tool } = deadly("send", 1);
    let waited = 0;
    const slow: Tool = {
      ...tool,
      execute: async (args, context) => {
        if (life.started === 0) return tool.execute(args, context);
        const from = w.clock.now();
        return new Promise((_, reject) => {
          context.signal.addEventListener("abort", () => {
            waited = w.clock.now() - from;
            reject(new Error("stopped"));
          });
        });
      },
      inDoubt: "halt",
      effect: "read",
    };
    const script = [calls({ name: "send", args: {} })];
    const run = await lives(w, life, [
      makeAgent(script, [{ ...slow, inDoubt: "retry" }], {
        authorize: under(),
      }),
      makeAgent(script, [{ ...slow, inDoubt: "retry" }], {
        authorize: under({ kind: "timeout", ms: 700 }),
      }),
    ]);
    expect(waited).toBe(700);
    expect(resultsOf(run)[0]?.text).toContain("no answer in 700ms");
  });

  it("hides in the answer of a tool that is asked what happened", async () => {
    const w = world();
    const { life, tool } = deadly("send", 1, {
      inDoubt: "reconcile",
      reconcile: async () => ok("it happened: canary-123"),
    });
    const script = [calls({ name: "send", args: {} })];
    const run = await lives(w, life, [
      makeAgent(script, [tool], { authorize: under() }),
      makeAgent(script, [tool], { authorize: under(redact) }),
    ]);
    expect(resultsOf(run)[0]?.text).toBe("it happened: [redacted]");
    expect(life.started).toBe(1);
  });

  it("hides in the result of a sub-run that was under way", async () => {
    const w = world();
    const { life, tool } = deadly("send", 1);
    const child = agentTool({
      name: "delegate",
      description: "d",
      agent: {
        name: "helper",
        model: byStep([
          calls({ name: "send", args: {} }),
          { text: "the code is canary-77" },
        ]),
        tools: [tool],
        limits: NO_LIMITS,
      },
    });
    const script = [calls({ name: "delegate", args: { task: "t" } })];
    const run = await lives(w, life, [
      makeAgent(script, [tool, child], { authorize: under() }),
      makeAgent(script, [tool, child], { authorize: under(redact) }),
    ]);
    expect(resultsOf(run)[0]?.text).toBe("the code is [redacted]");
  });

  it("charges a budget for what the new amount adds and no more", async () => {
    const w = world();
    const { life, tool } = deadly("send", 2);
    const script = [
      calls({ name: "send", args: {} }),
      calls({ name: "send", args: { n: 2 } }),
      calls({ name: "send", args: { n: 3 } }),
    ];
    const agent = (amount: number) =>
      makeAgent(script, [tool], { authorize: under(budget(amount, 10)) });
    // 3, then 2 more to make it 5, then nothing. The second call takes the
    // other 5.
    const run = await lives(w, life, [agent(3), agent(5), agent(5)]);
    const [first, second, third] = resultsOf(run);
    expect([first?.isError, second?.isError]).toEqual([false, false]);
    expect(third?.text).toContain("budget usd has 0 of 10 left");
  });

  it("leaves a call that may have happened to a person when it is over the new budget", async () => {
    const w = world();
    const { life, tool } = deadly("send", 1);
    const script = [calls({ name: "send", args: {} })];
    const run = await lives(w, life, [
      makeAgent(script, [tool], { authorize: under(budget(5, 10)) }),
      makeAgent(script, [tool], { authorize: under(budget(5, 4)) }),
    ]);
    expect(run.status).toBe("waiting");
    expect(life.started).toBe(1);
    const doubts = await dataOf(w.journal, "r", "call.in-doubt");
    expect(doubts.at(-1)?.handling).toBe("halt");
    expect(doubts.at(-1)?.why).toContain("budget usd");
  });
});

describe("a policy that changed after a person said yes", () => {
  it("holds together with the one the person saw", async () => {
    const { runtime, journal } = world();
    const tool = makeTool("send", () => ok("canary-1 and a long tail"), {
      effect: "write",
    });
    const script = [
      calls({ name: "send", args: {} }),
      calls({ name: "send", args: { n: 2 } }),
    ];
    const seen: Obligation[] = [
      { kind: "max-result-bytes", bytes: 14 },
      budget(6, 10),
    ];
    const before = makeAgent(script, [tool], {
      authorize: () => allow({ effect: "ask", obligations: seen }),
    });
    const after = makeAgent(script, [tool], {
      authorize: under(redact, budget(4, 100)),
    });
    const { runId } = await runtime.run(before, "go");
    const { calls: open } = await runtime.state(runId);
    await runtime.answerApproval(runId, {
      approval: open[0]?.approval?.id ?? "",
      verdict: "approve",
      by: "ana",
    });
    const { run } = await runtime.drive(after, runId);
    const [first, second] = resultsOf(run);
    expect(first?.text).toMatch(/^\[redacted\] and\n/);
    expect(first?.text).not.toContain("tail");
    // The second call was never asked about: only the new policy holds.
    expect(second?.text).toBe("[redacted] and a long tail");
    const [authorized] = await dataOf(journal, runId, "call.authorized");
    expect(authorized?.decision.obligations).toHaveLength(4);
    // The larger amount was taken, once, and then 4 for the second call.
    const { charges } = await runtime.state(runId);
    expect(charges.budgets.get("usd")).toBe(10);
  });
});

describe("a decision that asks for something odd", () => {
  it.each([
    ["a count that is not a number", { ...limit(1), limit: { count: NaN } }],
    ["a kind nobody knows", { kind: "teleport" }],
    ["a budget with a negative amount", budget(-5, 10)],
    ["a pattern that cannot be read", { kind: "redact", patterns: ["("] }],
  ])("is a no: %s", async (_, item) => {
    const { runtime } = world();
    let ran = false;
    const tool = makeTool("send", () => {
      ran = true;
      return ok("x");
    });
    const run = await runtime.run(
      makeAgent([calls({ name: "send", args: {} })], [tool], {
        authorize: under(item as Obligation),
      }),
      "go",
    );
    expect(ran).toBe(false);
    expect(resultsOf(run)[0]?.isError).toBe(true);
  });

  it("does not let two charges to one budget pass one at a time", async () => {
    const { runtime } = world();
    const run = await runtime.run(
      makeAgent(
        [calls({ name: "send", args: {} })],
        [makeTool("send", () => ok("x"))],
        { authorize: under(budget(3, 10), budget(4, 3)) },
      ),
      "go",
    );
    expect(resultsOf(run)[0]?.text).toContain("budget usd");
  });
});
