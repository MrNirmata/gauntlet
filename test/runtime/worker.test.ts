import { describe, expect, it } from "vitest";
import { GauntletError } from "../../src/base/errors.ts";
import { silentLogger } from "../../src/base/log.ts";
import { ScriptedModel } from "../../src/models/index.ts";
import {
  type Agent,
  Queue,
  runIdOf,
  Worker,
  type WorkerOptions,
} from "../../src/runtime/index.ts";
import {
  allow,
  byStep,
  calls,
  makeAgent,
  makeTool,
  NO_LIMITS,
  ok,
  world,
} from "./support.ts";

async function setup(
  agents: readonly Agent[],
  options: Partial<WorkerOptions> = {},
) {
  const w = world();
  const queue = await Queue.open(w.journal, w.clock);
  const make = () =>
    new Worker({
      ...w,
      queue,
      agents,
      logger: silentLogger,
      ...options,
    });
  // Moves time until the promise settles, in small steps.
  const until = async (done: Promise<unknown>, stepMs = 1000) => {
    let over = false;
    const settled = done.finally(() => {
      over = true;
    });
    settled.catch(() => {});
    for (let count = 0; count < 2000 && !over; count += 1) {
      await w.clock.advance(stepMs);
    }
    expect(over).toBe(true);
    return settled;
  };
  return { ...w, queue, make, until };
}

const named = (name: string, more: Partial<Agent>): Agent => ({
  name,
  model: byStep([{ text: "done" }]),
  tools: [],
  limits: NO_LIMITS,
  authorize: () => allow(),
  ...more,
});

describe("a worker", () => {
  it("runs work by priority and then by age, within its places", async () => {
    const order: string[] = [];
    let now = 0;
    let most = 0;
    const slow = makeTool("slow", async () => {
      now += 1;
      most = Math.max(most, now);
      await clock.sleep(100);
      now -= 1;
      return ok("x");
    });
    const model = new ScriptedModel((request) => {
      const last = request.messages.at(-1)?.content[0];
      if (last?.type !== "text") return { text: "done" };
      order.push(last.text);
      return calls({ name: "slow", args: {} });
    });
    const { queue, make, until, clock } = await setup(
      [named("a", { model, tools: [slow] })],
      { concurrency: 2 },
    );
    for (const [input, priority] of [
      ["low-1", 0],
      ["low-2", 0],
      ["high", 9],
      ["mid", 5],
    ] as const) {
      await queue.add({ agent: "a", input, priority });
    }
    await until(make().run({ untilIdle: true }), 50);
    expect(order).toEqual(["high", "mid", "low-1", "low-2"]);
    expect(most).toBe(2);
    expect(queue.items()).toEqual([]);
  });

  it("gives one principal no more than its places, and the others go on", async () => {
    const now = new Map<string, number>();
    const most = new Map<string, number>();
    const model = new ScriptedModel((request) =>
      request.messages.length === 1
        ? calls({ name: "slow", args: { who: "?" } })
        : { text: "done" },
    );
    const slow = makeTool("slow", async (_, { runId }) => {
      const { spec } = await runtime.snapshot(runId);
      const count = (now.get(spec.principal) ?? 0) + 1;
      now.set(spec.principal, count);
      most.set(spec.principal, Math.max(count, most.get(spec.principal) ?? 0));
      await clock.sleep(100);
      now.set(spec.principal, count - 1);
      return ok("x");
    });
    const { queue, make, until, clock, runtime } = await setup(
      [named("a", { model, tools: [slow] })],
      { concurrency: 4, perPrincipal: 1 },
    );
    for (let index = 0; index < 4; index += 1) {
      await queue.add({ agent: "a", input: "x", principal: "big" });
    }
    await queue.add({ agent: "a", input: "x", principal: "small" });
    await until(make().run({ untilIdle: true }), 50);
    expect(most).toEqual(
      new Map([
        ["big", 1],
        ["small", 1],
      ]),
    );
  });

  it("makes a run again when the fault was not in the work and nothing was changed", async () => {
    let runs = 0;
    const model = new ScriptedModel(() => {
      runs += 1;
      throw new GauntletError("invalid-argument", "the provider said no");
    });
    const { queue, make, until, runtime } = await setup([
      named("a", { model }),
    ]);
    const { item } = await queue.add({ agent: "a", input: "x" });
    await until(make().run({ untilIdle: true }));
    expect(runs).toBe(3);
    expect(runtime.list()).toEqual([`${item}-1`, `${item}-2`, `${item}-3`]);
    const [dead] = await queue.dead();
    expect(dead?.why).toContain("model-error");
  });

  it("does not make a run again that has changed something", async () => {
    let sent = 0;
    const model = new ScriptedModel((request) => {
      if (request.messages.length === 1) {
        return calls({ name: "send", args: {} });
      }
      throw new GauntletError("invalid-argument", "the provider said no");
    });
    const send = makeTool(
      "send",
      () => {
        sent += 1;
        return ok("sent");
      },
      { effect: "write" },
    );
    const { queue, make, until } = await setup([
      named("a", { model, tools: [send] }),
    ]);
    await queue.add({ agent: "a", input: "x" });
    await until(make().run({ untilIdle: true }));
    expect(sent).toBe(1);
    const [dead] = await queue.dead();
    expect(dead?.attempt).toBe(1);
    expect(dead?.why).toContain("begun to change things");
  });

  it("puts work without an agent among the dead", async () => {
    const { queue, make, until } = await setup([]);
    await queue.add({ agent: "nobody", input: "x" });
    await until(make().run({ untilIdle: true }));
    expect((await queue.dead())[0]?.why).toBe("there is no agent nobody");
  });

  it("leaves a run that waits for a person and goes on when the person answers", async () => {
    const asking = makeAgent(
      [calls({ name: "send", args: {} })],
      [makeTool("send", () => ok("sent"), { effect: "write" })],
      { name: "a", authorize: () => allow({ effect: "ask" }) },
    );
    const { queue, make, until, runtime, clock } = await setup(
      [asking, named("b", {})],
      { concurrency: 1 },
    );
    const { item } = await queue.add({ agent: "a", input: "x", priority: 9 });
    await queue.add({ agent: "b", input: "y" });
    const worker = make();
    const running = worker.run();
    await clock.advance(10);
    // The one place is free for the other one.
    expect(queue.items().map(({ id }) => id)).toEqual([item]);
    const state = await runtime.state(`${item}-1`);
    const approval = state.calls[0]?.approval?.id ?? "";
    await runtime.answerApproval(`${item}-1`, {
      approval,
      verdict: "approve",
      by: "ana",
    });
    await clock.advance(10);
    expect(queue.items()).toEqual([]);
    expect((await runtime.snapshot(`${item}-1`)).status).toBe("completed");
    await until(Promise.all([worker.stop(), running]));
  });

  it("stops at a point where the run can be left, and another worker ends it", async () => {
    let calledTwice = 0;
    const slow = makeTool(
      "slow",
      async () => {
        calledTwice += 1;
        await clock.sleep(5000);
        return ok("x");
      },
      { effect: "write" },
    );
    const { queue, make, until, clock, runtime } = await setup([
      makeAgent([calls({ name: "slow", args: {} })], [slow], { name: "a" }),
    ]);
    const { item } = await queue.add({ agent: "a", input: "x" });
    const first = make();
    const running = first.run();
    await clock.advance(100);
    await until(first.stop({ deadlineMs: 60_000 }), 500);
    await running;
    const left = await runtime.state(`${item}-1`);
    expect(left.ended).toBeUndefined();
    expect(left.calls.length === 0 || left.calls[0]?.phase === "done").toBe(
      true,
    );
    await until(make().run({ untilIdle: true }));
    expect((await runtime.snapshot(`${item}-1`)).status).toBe("completed");
    expect(calledTwice).toBe(1);
  });

  it("does the work of a schedule when its time comes, once for two workers", async () => {
    const { queue, make, until, clock, runtime, journal } = await setup([
      named("a", {}),
    ]);
    await queue.schedule("hourly", "0 * * * *", { agent: "a", input: "x" });
    const other = await Queue.open(journal, clock);
    const workers = [
      make(),
      new Worker({
        runtime,
        journal,
        clock,
        queue: other,
        agents: [named("a", {})],
        logger: silentLogger,
      }),
    ];
    const running = workers.map((worker) => worker.run());
    await clock.advance(3 * 3_600_000 + 1000);
    await clock.advance(1000);
    expect(runtime.list()).toHaveLength(3);
    await queue.refresh();
    expect(queue.items().map(runIdOf)).toEqual([]);
    await until(Promise.all(workers.map((worker) => worker.stop())));
    await Promise.all(running);
  });
});
