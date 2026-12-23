import { describe, expect, it } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { GauntletError } from "../../src/base/errors.ts";
import { Prng } from "../../src/base/prng.ts";
import { type Journal, memoryJournal } from "../../src/journal/index.ts";
import { ScriptedModel, type ScriptedReply } from "../../src/models/index.ts";
import type { Obligation } from "../../src/policy/types.ts";
import {
  type Agent,
  type AgentToolOptions,
  type Authorize,
  agentTool,
  createRuntime,
  type RunState,
  type Tool,
} from "../../src/runtime/index.ts";
import { Crash, Fuse, fused } from "./crash-world.ts";
import {
  allow,
  byStep,
  calls,
  codeOf,
  dataOf,
  makeAgent,
  makeTool,
  NO_LIMITS,
  ok,
  resultsOf,
  START,
  within,
  world,
} from "./support.ts";

const HOUR = 3_600_000;
const usage = { inputTokens: 100, outputTokens: 10, cachedInputTokens: 0 };

const atMost = (count: number): Obligation => ({
  kind: "limit",
  limit: { count, windowMs: HOUR, per: "session" },
  rule: "few",
});
const takes = (amount: number, max: number): Obligation => ({
  kind: "budget",
  name: "money",
  amount,
  max,
  rule: "paid",
});

function worker() {
  const done: string[] = [];
  const tool = makeTool(
    "work",
    (_, { idempotencyKey }) => {
      done.push(idempotencyKey);
      return ok("worked");
    },
    { effect: "write" },
  );
  return { done, tool };
}

function helper(
  name: string,
  replies: readonly ScriptedReply[],
  tools: readonly Tool[],
  more: Partial<AgentToolOptions["agent"]> = {},
): Tool {
  return agentTool({
    name,
    description: name,
    agent: {
      name,
      model: byStep(replies.map((reply) => ({ usage, ...reply }))),
      tools,
      limits: NO_LIMITS,
      ...more,
    },
  });
}

const work = calls({ name: "work", args: { n: 1 } });
const to = (name: string) => ({ name, args: { task: "help" } });
const onWork =
  (...obligations: Obligation[]): Authorize =>
  ({ tool }) =>
    tool === "work" ? allow({ obligations }) : allow();
const money = ({ charges }: RunState): number =>
  charges.budgets.get("money") ?? 0;

it("a tool is told the tree it works for, and what was read there", async () => {
  const { runtime } = world();
  const seen: unknown[] = [];
  const web = makeTool("web", () => ({ ...ok("text"), untrusted: true }));
  const tool = makeTool("work", (_, { runId, session, untrusted }) => {
    seen.push([runId, session, untrusted]);
    return ok("worked");
  });
  const child = helper("delegate", [work], [tool]);
  await runtime.run(
    makeAgent(
      [work, calls({ name: "web", args: {} }), calls(to("delegate"))],
      [tool, web, child],
    ),
    "go",
    { runId: "r" },
  );
  expect(seen).toEqual([
    ["r", "r", false],
    ["r-3.1", "r", true],
  ]);
});

describe("a limit of the policy", () => {
  it("per session holds for all children together, and for the parent after them", async () => {
    const { runtime } = world();
    const { done, tool } = worker();
    const child = helper("delegate", [work], [tool]);
    const run = await runtime.run(
      makeAgent(
        [calls(to("delegate"), to("delegate")), calls(to("delegate")), work],
        [tool, child],
        { authorize: onWork(atMost(1)) },
      ),
      "go",
    );
    expect(run.status).toBe("completed");
    expect(done).toEqual([`${run.runId}-1.1:1.1`]);
    expect(resultsOf(run).at(-1)?.text).toContain("allows 1 calls");
  });

  it("holds for a child after its parent used it up", async () => {
    const { runtime } = world();
    const { done, tool } = worker();
    const child = helper("delegate", [work], [tool]);
    const run = await runtime.run(
      makeAgent([work, calls(to("delegate"))], [tool, child], {
        authorize: onWork(atMost(1)),
      }),
      "go",
    );
    expect(done).toEqual([`${run.runId}:1.1`]);
  });

  it("counts calls in the window only, across runs as well", async () => {
    const { runtime, clock } = world();
    const { done, tool } = worker();
    const pause = makeTool("pause", async () => {
      await clock.sleep(HOUR);
      return ok("later");
    });
    const slow = { ...pause, timeoutMs: 2 * HOUR };
    const child = helper("delegate", [work], [tool]);
    const running = runtime.run(
      makeAgent(
        [
          calls(to("delegate")),
          calls({ name: "pause", args: {} }),
          calls(to("delegate"), to("delegate")),
        ],
        [tool, slow, child],
        { authorize: onWork(atMost(1)) },
      ),
      "go",
    );
    await within(clock, running, 60_000);
    expect(done).toHaveLength(2);
  });

  it("on a budget holds for children of children", async () => {
    const { runtime } = world();
    const { done, tool } = worker();
    const inner = helper("inner", [work, work], [tool]);
    const outer = helper("outer", [work, calls(to("inner"))], [tool, inner]);
    const run = await runtime.run(
      makeAgent([calls(to("outer"), to("inner")), work], [tool, inner, outer], {
        authorize: onWork(takes(3, 10)),
      }),
      "go",
    );
    // Three times 3, of 10.
    expect(done).toHaveLength(3);
    expect(money(await runtime.state(run.runId))).toBe(9);
  });

  it("is asked about the session of the first run", async () => {
    const { runtime } = world();
    const { tool } = worker();
    const sessions = new Set<string>();
    const inner = helper("inner", [work], [tool]);
    const outer = helper("outer", [calls(to("inner"))], [tool, inner]);
    const run = await runtime.run(
      makeAgent([calls(to("outer"))], [tool, inner, outer], {
        authorize: ({ session }) => {
          sessions.add(session);
          return allow();
        },
      }),
      "go",
    );
    expect([...sessions]).toEqual([run.runId]);
  });

  it("that is new for the call that started a child counts what the child has used", async () => {
    const { runtime } = world();
    const { done, tool } = worker();
    const send = makeTool("send", () => ok("sent"), { effect: "write" });
    const child = helper(
      "delegate",
      [work, calls({ name: "send", args: {} }), work],
      [tool, send],
    );
    const agent = (more: Obligation[]): Agent =>
      makeAgent([calls(to("delegate"))], [tool, send, child], {
        authorize: ({ tool: name }) => {
          if (name === "send") return allow({ effect: "ask" });
          if (name === "work") return allow({ obligations: [takes(6, 10)] });
          return allow({ obligations: more });
        },
      });
    const { runId, status } = await runtime.run(agent([]), "go");
    expect(status).toBe("waiting");
    // 6 are used, below, and the call that started it now takes 5.
    const { run } = await runtime.drive(agent([takes(5, 10)]), runId);
    expect(done).toHaveLength(1);
    // It waits, so the policy is not asked before the person has answered.
    expect(run.status).toBe("waiting");
    const childId = `${runId}-1.1`;
    const [asked] = (await runtime.state(childId)).calls;
    await runtime.answerApproval(childId, {
      approval: asked?.approval?.id ?? "",
      verdict: "approve",
      by: "ana",
    });
    const after = await runtime.drive(agent([takes(5, 10)]), runId);
    expect(after.run.status).toBe("completed");
    expect(resultsOf(after.run)[0]?.text).toContain("4 of 10 left");
    const state = await runtime.state(runId);
    expect(money(state)).toBe(6);
    expect((await runtime.state(childId)).ended?.status).toBe("cancelled");
  });
});

describe("two children of one response", () => {
  it("do not run at the same time, also when they only read", async () => {
    const { runtime, clock } = world();
    let now = 0;
    let most = 0;
    const look = makeTool("look", async () => {
      now += 1;
      most = Math.max(most, now);
      await clock.sleep(1000);
      now -= 1;
      return ok("x");
    });
    const child = helper(
      "delegate",
      [calls({ name: "look", args: {} })],
      [look],
    );
    const running = runtime.run(
      makeAgent(
        [calls(to("delegate"), to("delegate"), to("delegate"))],
        [look, child],
      ),
      "go",
    );
    await within(clock, running);
    expect(most).toBe(1);
  });
});

// Everything the runs of a tree used, counted from the records of each run.
async function countedFrom(journal: Journal) {
  const all = { input: 0, steps: 0, toolCalls: 0, money: 0, works: 0 };
  for (const stream of journal.streams("run:")) {
    const runId = stream.slice("run:".length);
    for (const { usage: used } of await dataOf(
      journal,
      runId,
      "model.responded",
    )) {
      all.input += used.inputTokens;
      all.steps += 1;
    }
    const started = await dataOf(journal, runId, "call.started");
    all.toolCalls += started.filter(({ attempt }) => attempt === 1).length;
    const paid = new Map<string, number>();
    for (const { call, decision } of await dataOf(
      journal,
      runId,
      "call.authorized",
    )) {
      for (const item of decision.obligations) {
        if (item.kind === "limit" && !paid.has(call)) all.works += 1;
        if (item.kind !== "budget") continue;
        paid.set(call, Math.max(paid.get(call) ?? 0, item.amount));
      }
    }
    for (const amount of paid.values()) all.money += amount;
  }
  return all;
}

async function checkTree(
  runtime: ReturnType<typeof createRuntime>,
  journal: Journal,
  runId: string,
  where: string,
): Promise<RunState> {
  const root = await runtime.state(runId);
  const counted = await countedFrom(journal);
  expect(
    {
      input: root.usage.inputTokens,
      steps: root.steps + root.childSteps,
      toolCalls: root.toolCalls,
      money: money(root),
    },
    where,
  ).toEqual({
    input: counted.input,
    steps: counted.steps,
    toolCalls: counted.toolCalls,
    money: counted.money,
  });
  for (const id of runtime.list()) {
    expect((await runtime.state(id)).ended, `${where}: ${id}`).toBeDefined();
  }
  return root;
}

describe("what a child used comes back", () => {
  const policy = onWork(takes(2, 100));

  it("when it fails", async () => {
    const { runtime, journal } = world();
    const { tool } = worker();
    const child = helper("delegate", [work, work, work], [tool], {
      limits: { ...NO_LIMITS, maxSteps: 2 },
    });
    const run = await runtime.run(
      makeAgent([calls(to("delegate"))], [tool, child], { authorize: policy }),
      "go",
    );
    expect(resultsOf(run)[0]?.isError).toBe(true);
    expect(money(await checkTree(runtime, journal, run.runId, ""))).toBe(4);
  });

  it("when it is cancelled with a child of its own", async () => {
    const { runtime, journal, clock } = world();
    const { tool } = worker();
    const wait = makeTool(
      "wait",
      (_, { signal }) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve(ok("part")));
        }),
      { effect: "write" },
    );
    const inner = helper(
      "inner",
      [work, calls({ name: "wait", args: {} })],
      [tool, wait],
    );
    const outer = helper(
      "outer",
      [work, calls(to("inner"))],
      [tool, wait, inner],
    );
    const agent = makeAgent([calls(to("outer"))], [tool, wait, inner, outer], {
      authorize: policy,
    });
    const runId = await runtime.start(agent, "go");
    const running = runtime.drive(agent, runId);
    await clock.advance(100);
    await runtime.cancel(runId, { by: "ana" });
    await within(clock, running, 100);
    expect(money(await checkTree(runtime, journal, runId, ""))).toBe(4);
  });

  // A child that is left in the middle, with a model that is not there.
  async function left(limits = NO_LIMITS) {
    const w = world();
    const { tool } = worker();
    const broken = new ScriptedModel(({ metadata }) => {
      if (metadata?.step === 1) return { usage, ...work };
      throw new GauntletError("unavailable", "gone", { retryable: true });
    });
    const child = helper("delegate", [], [tool], { model: broken });
    const agentWith = (tools: readonly Tool[], authorize = policy): Agent =>
      makeAgent([calls(to("delegate"))], tools, { authorize, limits });
    const agent = agentWith([tool, child]);
    const runId = await w.runtime.start(agent, "go");
    const { run } = await within(w.clock, w.runtime.drive(agent, runId));
    expect(run.status).toBe("queued");
    expect((await w.runtime.state(`${runId}-1.1`)).ended).toBeUndefined();
    return { ...w, agent, agentWith, tool, child, runId };
  }

  it("when its parent runs out of time while it is left", async () => {
    const { runtime, journal, clock, agent, runId } = await left({
      ...NO_LIMITS,
      maxWallMs: HOUR,
    });
    await clock.advance(HOUR);
    const { run } = await runtime.drive(agent, runId);
    expect(run.stop).toBe("time-limit");
    expect(money(await checkTree(runtime, journal, runId, ""))).toBe(2);
  });

  it("when the process dies while that parent ends", async () => {
    let ended = false;
    for (let point = 1; !ended; point += 1) {
      const { journal, clock, agent, runId } = await left({
        ...NO_LIMITS,
        maxWallMs: HOUR,
      });
      await clock.advance(HOUR);
      const drive = async (fuse: Fuse) => {
        const runtime = createRuntime({
          journal: fused(journal, fuse),
          clock,
          abandonedSeq: journal.head().seq,
        });
        // The lease on the child can outlive the driver that died with it.
        await within(clock, runtime.drive(agent, runId));
        return runtime;
      };
      ended = await drive(new Fuse(point)).then(
        () => true,
        () => false,
      );
      const runtime = await drive(new Fuse(Number.POSITIVE_INFINITY));
      const root = await checkTree(runtime, journal, runId, `point ${point}`);
      expect(root.ended?.stop).toBe("time-limit");
      expect(money(root)).toBe(2);
      if (ended) expect(point).toBeGreaterThan(8);
    }
  });

  it("when the policy says no to it by now, or asks for a person", async () => {
    for (const effect of ["deny", "ask"] as const) {
      const { runtime, journal, clock, agentWith, tool, child, runId } =
        await left();
      await clock.advance(HOUR);
      const agent = agentWith([tool, child], () =>
        allow({ effect, reason: "closed" }),
      );
      const { run } = await runtime.drive(agent, runId);
      expect(run.status, effect).toBe("completed");
      expect(resultsOf(run)[0]?.isError).toBe(true);
      expect(money(await checkTree(runtime, journal, runId, effect))).toBe(2);
    }
  });

  it("when the tool that started it was changed or is gone", async () => {
    const changes: ((tool: Tool, child: Tool) => Tool[])[] = [
      (tool, child) => [
        tool,
        { ...child, spec: { ...child.spec, description: "changed" } },
      ],
      (tool) => [tool, makeTool("delegate", () => ok("x"))],
      (tool) => [tool],
    ];
    for (const change of changes) {
      const { runtime, journal, clock, agentWith, tool, child, runId } =
        await left();
      await clock.advance(HOUR);
      const agent = agentWith(change(tool, child));
      const { run } = await runtime.drive(agent, runId);
      expect(run.status).toBe("completed");
      expect(resultsOf(run)[0]?.isError).toBe(true);
      expect(money(await checkTree(runtime, journal, runId, ""))).toBe(2);
    }
  });
});

describe("a run that has the name a child would have", () => {
  it("is not taken for the child, and is not cancelled with the parent", async () => {
    const { runtime } = world();
    const { tool } = worker();
    const child = helper("delegate", [{ text: "helped" }], [tool]);
    const agent = makeAgent([calls(to("delegate"))], [tool, child]);
    const other = await runtime.start(agent, "mine", { runId: "r-1.1" });
    const run = await runtime.run(agent, "go", { runId: "r" });
    expect(resultsOf(run)[0]?.isError).toBe(true);
    expect((await runtime.state(other)).ended).toBeUndefined();
    expect(await codeOf(runtime.drive(agent, other))).toBe("resolved");
  });
});

// A random tree of agents three deep. Each works, and hands work on.
function randomTree(prng: Prng, tool: Tool): Agent {
  const replies = (names: readonly string[]): ScriptedReply[] =>
    Array.from({ length: 1 + prng.int(3) }, () => ({
      usage,
      ...calls(
        ...Array.from({ length: 1 + prng.int(2) }, () =>
          names.length > 0 && prng.chance(0.5)
            ? to(prng.pick(names))
            : { name: "work", args: { n: 1 + prng.int(3) } },
        ),
      ),
    }));
  const some = () =>
    prng.chance(0.3)
      ? { limits: { ...NO_LIMITS, maxSteps: 1 + prng.int(3) } }
      : {};
  const inner = helper("inner", replies([]), [tool], some());
  const outer = helper("outer", replies(["inner"]), [tool, inner], some());
  return makeAgent(replies(["inner", "outer"]), [tool, inner, outer], {
    limits: {
      ...NO_LIMITS,
      maxSteps: 4 + prng.int(12),
      maxToolCalls: 4 + prng.int(10),
    },
    authorize: ({ tool: name, args }) =>
      name === "work"
        ? allow({ obligations: [atMost(5), takes(Number(args.n), 9)] })
        : allow({ obligations: [takes(0.5, 9)] }),
  });
}

describe("a tree of runs", () => {
  it("keeps to its limits wherever it is killed, and counts everything once", async () => {
    let points = 0;
    let children = 0;
    for (let seed = 0; seed < 25; seed += 1) {
      const live = async (
        fuse: Fuse,
        inner: Journal,
        clock: VirtualClock,
        done: Map<string, number>,
      ) => {
        const tool = makeTool(
          "work",
          (_, { idempotencyKey }) => {
            fuse.pass("before the work");
            // The other side knows the key.
            done.set(idempotencyKey, 1);
            fuse.pass("after the work");
            return ok("worked");
          },
          { effect: "write" },
        );
        const journal = fused(inner, fuse);
        const runtime = createRuntime({
          journal,
          clock,
          abandonedSeq: inner.head().seq,
        });
        const agent = randomTree(new Prng(seed), tool);
        await runtime.start(agent, "go", { runId: "r" });
        await runtime.drive(agent, "r");
        return runtime;
      };
      const check = async (
        runtime: ReturnType<typeof createRuntime>,
        journal: Journal,
        done: Map<string, number>,
        where: string,
      ) => {
        const root = await checkTree(runtime, journal, "r", where);
        const { works } = await countedFrom(journal);
        expect(works, where).toBeLessThanOrEqual(5);
        expect(done.size, where).toBeLessThanOrEqual(5);
        expect(money(root), where).toBeLessThanOrEqual(9);
        expect(root.steps + root.childSteps, where).toBeLessThanOrEqual(
          root.limits.maxSteps,
        );
        expect(root.toolCalls, where).toBeLessThanOrEqual(
          root.limits.maxToolCalls,
        );
        return { ended: root.ended?.stop, charges: root.charges, done };
      };

      const clock = new VirtualClock(START);
      const whole = memoryJournal({ clock });
      const fuse = new Fuse(Number.POSITIVE_INFINITY);
      const done = new Map<string, number>();
      const runtime = await live(fuse, whole, clock, done);
      const expected = await check(runtime, whole, done, `seed ${seed}`);
      children += runtime.list().length - 1;
      const every = 1 + Math.floor(fuse.points / 40);
      for (let point = 1; point <= fuse.points; point += every) {
        const where = `seed ${seed}, point ${point}, ${fuse.names[point - 1]}`;
        points += 1;
        const again = new Map<string, number>();
        const journal = memoryJournal({ clock });
        await live(new Fuse(point), journal, clock, again).then(
          () => {
            throw new Error(`${where}: it did not die`);
          },
          (error: Error) => {
            const isCrash =
              error instanceof Crash || error.cause instanceof Crash;
            if (!isCrash) throw error;
          },
        );
        const after = await live(
          new Fuse(Number.POSITIVE_INFINITY),
          journal,
          clock,
          again,
        );
        expect(await check(after, journal, again, where), where).toEqual(
          expected,
        );
      }
    }
    expect(points).toBeGreaterThan(400);
    expect(children).toBeGreaterThan(25);
  }, 60_000);
});
