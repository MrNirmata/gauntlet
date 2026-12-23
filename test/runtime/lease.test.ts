import { describe, expect, it } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { Prng } from "../../src/base/prng.ts";
import { type Journal, memoryJournal } from "../../src/journal/index.ts";
import {
  type Agent,
  createRuntime,
  type RunSnapshot,
} from "../../src/runtime/index.ts";
import {
  calls,
  codeOf,
  dataOf,
  makeAgent,
  makeTool,
  ok,
  resultsOf,
  START,
  within,
} from "./support.ts";

const LEASE = 30_000;

function workers(journal: Journal, clock: VirtualClock, count: number) {
  return Array.from({ length: count }, (_, index) =>
    createRuntime({ journal, clock, worker: `w${index}`, leaseMs: LEASE }),
  );
}

// The journal as one worker sees it. While it is frozen nothing of what the
// worker writes gets there, like a process that is stopped or cut off.
function freezable(journal: Journal) {
  let thaw: (() => void) | undefined;
  let gate: Promise<void> | undefined;
  const wrapped: Journal = {
    append: async (records, options) => {
      await gate;
      return journal.append(records, options);
    },
    read: (options) => journal.read(options),
    version: (stream) => journal.version(stream),
    streams: (prefix) => journal.streams(prefix),
    head: () => journal.head(),
    // It hears nothing either.
    subscribe: () => () => {},
    verify: () => journal.verify(),
    close: () => journal.close(),
  };
  return {
    journal: wrapped,
    freeze: () => {
      gate = new Promise((resolve) => {
        thaw = resolve;
      });
    },
    thaw: () => {
      gate = undefined;
      thaw?.();
    },
  };
}

describe("two workers and one run", () => {
  it("one drives it and the other one is told until when", async () => {
    const clock = new VirtualClock(START);
    const journal = memoryJournal({ clock });
    const [one, two] = workers(journal, clock, 2);
    if (!one || !two) throw new Error("no workers");
    let ran = 0;
    const tool = makeTool(
      "slow",
      async () => {
        ran += 1;
        await clock.sleep(100_000);
        return ok("x");
      },
      { effect: "write" },
    );
    const agent = makeAgent([calls({ name: "slow", args: {} })], [tool]);
    const runId = await one.start(agent, "go");
    const driving = one.drive(agent, runId);
    // Long past the first lease: the first worker keeps it up.
    for (let count = 0; count < 9; count += 1) {
      await clock.advance(10_000);
      expect(await codeOf(two.drive(agent, runId))).toBe("conflict");
    }
    const { run } = await within(clock, driving);
    expect(run.status).toBe("completed");
    expect(ran).toBe(1);
  });

  it("that start at the same moment never run a call twice", async () => {
    for (let seed = 0; seed < 60; seed += 1) {
      const prng = new Prng(seed);
      const clock = new VirtualClock(START);
      const journal = memoryJournal({ clock });
      const ran = new Map<string, number>();
      const tool = makeTool(
        "act",
        async (_, { idempotencyKey }) => {
          ran.set(idempotencyKey, (ran.get(idempotencyKey) ?? 0) + 1);
          await clock.sleep(prng.int(500));
          return ok("x");
        },
        { effect: "write", inDoubt: "halt" },
      );
      const agent = makeAgent(
        [1, 2, 3].map((n) => calls({ name: "act", args: { n } })),
        [tool],
      );
      const all = workers(journal, clock, 3);
      const runs = all.map(async (runtime): Promise<RunSnapshot> => {
        const runId = await runtime.start(agent, "go", { runId: "r" });
        for (;;) {
          try {
            return (await runtime.drive(agent, runId)).run;
          } catch {
            await clock.sleep(1 + prng.int(300));
          }
        }
      });
      const ended = await within(clock, Promise.all(runs), 100);
      for (const run of ended) expect(run.status).toBe("completed");
      expect([...ran.values()], `seed ${seed}`).toEqual([1, 1, 1]);
    }
  });
});

describe("a worker that was away longer than its lease", () => {
  const setup = () => {
    const clock = new VirtualClock(START);
    const journal = memoryJournal({ clock });
    const cold = freezable(journal);
    const old = createRuntime({
      journal: cold.journal,
      clock,
      worker: "old",
      leaseMs: LEASE,
    });
    const fresh = createRuntime({
      journal,
      clock,
      worker: "fresh",
      leaseMs: LEASE,
    });
    return { clock, journal, cold, old, fresh };
  };

  it("cannot write, and starts no other tool", async () => {
    const { clock, journal, cold, old, fresh } = setup();
    const ran: string[] = [];
    const agentOf = (who: string): Agent =>
      makeAgent(
        [calls({ name: "a", args: {} }), calls({ name: "b", args: {} })],
        ["a", "b"].map((name) =>
          makeTool(
            name,
            async () => {
              ran.push(`${who} ${name}`);
              if (who === "old") cold.freeze();
              return ok(`from ${who}`);
            },
            { effect: "write", inDoubt: "retry" },
          ),
        ),
      );
    const runId = await old.start(agentOf("old"), "go");
    const stale = codeOf(old.drive(agentOf("old"), runId));
    await clock.advance(1000);
    // The old one ran the first tool and is stuck with the result.
    expect(ran).toEqual(["old a"]);
    await clock.advance(LEASE + 1);
    const { run } = await fresh.drive(agentOf("fresh"), runId);
    expect(run.status).toBe("completed");
    const { version } = await fresh.state(runId);
    cold.thaw();
    expect(await within(clock, stale)).toBe("conflict");
    expect(ran).toEqual(["old a", "fresh a", "fresh b"]);
    expect((await fresh.state(runId)).version).toBe(version);
    // The second attempt was announced.
    const [doubt] = await dataOf(journal, runId, "call.in-doubt");
    expect(doubt).toMatchObject({ call: "1.1", handling: "retry" });
  });

  it("cannot write while the next worker is in the middle of the run", async () => {
    const { clock, cold, old, fresh } = setup();
    const agentOf = (who: string): Agent =>
      makeAgent(
        [calls({ name: "a", args: {} })],
        [
          makeTool(
            "a",
            async () => {
              if (who === "old") cold.freeze();
              else await clock.sleep(20_000);
              return ok(`from ${who}`);
            },
            { effect: "write", inDoubt: "retry" },
          ),
        ],
      );
    const runId = await old.start(agentOf("old"), "go");
    const stale = codeOf(old.drive(agentOf("old"), runId));
    await clock.advance(LEASE + 1);
    const driving = fresh.drive(agentOf("fresh"), runId);
    await clock.advance(5000);
    const { version } = await fresh.state(runId);
    // The old one hands in its result, and it is not taken.
    cold.thaw();
    await clock.advance(1);
    expect((await fresh.state(runId)).version).toBe(version);
    const { run } = await within(clock, driving);
    expect(resultsOf(run)[0]?.text).toBe("from fresh");
    expect(await within(clock, stale)).toBe("conflict");
  });

  it("does not run the call whose start it had just written", async () => {
    const { clock, old, fresh, journal } = setup();
    // The start is durable, and then the process sleeps before it hears so.
    const ran: string[] = [];
    let late = false;
    const sleepy: Journal = {
      ...freezable(journal).journal,
      append: async (records, options) => {
        const written = await journal.append(records, options);
        if (!late && records.some(({ type }) => type === "call.started")) {
          late = true;
          await clock.sleep(LEASE * 3);
        }
        return written;
      },
    };
    const slow = createRuntime({
      journal: sleepy,
      clock,
      worker: "slow",
      leaseMs: LEASE,
    });
    const agentOf = (who: string): Agent =>
      makeAgent(
        [calls({ name: "a", args: {} })],
        [
          makeTool(
            "a",
            () => {
              ran.push(who);
              return ok("x");
            },
            { effect: "write", inDoubt: "halt" },
          ),
        ],
      );
    const runId = await old.start(agentOf("old"), "go");
    const stale = codeOf(slow.drive(agentOf("slow"), runId));
    await clock.advance(LEASE * 2);
    const taken = await fresh.drive(agentOf("fresh"), runId);
    expect(taken.run.status).toBe("waiting");
    expect(await within(clock, stale)).toBe("conflict");
    expect(ran).toEqual([]);
  });
});
