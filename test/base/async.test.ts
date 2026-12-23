import { getEventListeners } from "node:events";
import { describe, expect, it } from "vitest";
import {
  AsyncQueue,
  backoffMs,
  DEFAULT_RETRY,
  deferred,
  GauntletError,
  KeyedMutex,
  mapLimit,
  Prng,
  retry,
  Semaphore,
  VirtualClock,
  withDeadline,
} from "../../src/base/index.ts";

const code = (name: string) => expect.objectContaining({ code: name });
const listeners = (signal: AbortSignal) =>
  getEventListeners(signal, "abort").length;
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("withDeadline", () => {
  it("settles at the limit when the task ignores its signal", async () => {
    const clock = new VirtualClock();
    const parent = new AbortController();
    const stuck = deferred<void>();
    let inner: AbortSignal | undefined;
    const result = withDeadline(clock, 100, parent.signal, (signal) => {
      inner = signal;
      return stuck.promise;
    });
    const outcome = expect(result).rejects.toThrowError(code("timeout"));
    await clock.advance(99);
    expect(inner?.aborted).toBe(false);
    await clock.advance(1);
    await outcome;
    expect(inner?.aborted).toBe(true);
    expect(listeners(parent.signal)).toBe(0);
    // Vitest fails the run on an unhandled rejection.
    stuck.reject(new Error("late"));
    await turn();
  });

  it("leaves no sleeper and no listener after a task that finished", async () => {
    const clock = new VirtualClock();
    const parent = new AbortController();
    for (let round = 0; round < 50; round += 1) {
      await withDeadline(clock, 1000, parent.signal, async () => round);
    }
    await expect(
      withDeadline(clock, 1000, parent.signal, async () => {
        throw new Error("no");
      }),
    ).rejects.toThrowError("no");
    await turn();
    expect(clock.pending).toBe(0);
    expect(listeners(parent.signal)).toBe(0);
  });

  it("reports cancellation even when the task rejects with its own error first", async () => {
    const parent = new AbortController();
    const result = withDeadline(
      new VirtualClock(),
      1000,
      parent.signal,
      (signal) =>
        new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("socket")));
        }),
    );
    const outcome = expect(result).rejects.toMatchObject({
      code: "cancelled",
      cause: "shutdown",
    });
    parent.abort("shutdown");
    await outcome;
  });

  it("does not start a task for a signal that is already aborted", async () => {
    let started = false;
    const result = withDeadline(
      new VirtualClock(),
      10,
      AbortSignal.abort(),
      async () => {
        started = true;
      },
    );
    await expect(result).rejects.toThrowError(code("cancelled"));
    expect(started).toBe(false);
  });

  it("refuses a limit that is not a number, which would be no limit", async () => {
    const never = () => new Promise<void>(() => {});
    await expect(
      withDeadline(new VirtualClock(), Number.NaN, undefined, never),
    ).rejects.toThrowError(code("invalid-argument"));
  });
});

describe("retry", () => {
  const flaky = (failures: number, error: () => Error) => {
    let calls = 0;
    return {
      task: async () => {
        calls += 1;
        if (calls <= failures) throw error();
        return calls;
      },
      calls: () => calls,
    };
  };
  const context = (clock = new VirtualClock()) => {
    const waits: number[] = [];
    return {
      clock,
      prng: new Prng(1),
      waits,
      onRetry: (_attempt: number, ms: number) => void waits.push(ms),
    };
  };
  const busy = (details = {}) =>
    new GauntletError("unavailable", "busy", { details });
  const FIXED = { ...DEFAULT_RETRY, jitter: 0 };

  it("doubles the wait up to the ceiling and stops at the last attempt", async () => {
    const run = context();
    const { task, calls } = flaky(99, busy);
    const policy = { attempts: 6, baseMs: 100, maxMs: 500, jitter: 0 };
    const outcome = expect(retry(policy, run, task)).rejects.toThrowError(
      code("unavailable"),
    );
    await run.clock.advance(100 + 200 + 400 + 500 + 500);
    await outcome;
    expect(run.waits).toEqual([100, 200, 400, 500, 500]);
    expect(calls()).toBe(6);
  });

  it("keeps jitter between the fixed share and the ceiling", () => {
    const policy = { attempts: 9, baseMs: 100, maxMs: 10_000, jitter: 0.4 };
    const prng = new Prng("jitter");
    for (let round = 0; round < 1000; round += 1) {
      const wait = backoffMs(policy, 3, prng);
      expect(wait).toBeGreaterThanOrEqual(240);
      expect(wait).toBeLessThan(400);
    }
    expect(backoffMs({ ...policy, baseMs: 0 }, 5000, prng)).toBe(0);
  });

  it("does not repeat what failed for good", async () => {
    const { task, calls } = flaky(1, () => new GauntletError("denied", "no"));
    await expect(retry(FIXED, context(), task)).rejects.toThrowError(
      code("denied"),
    );
    expect(calls()).toBe(1);
  });

  it("waits as long as the server asked, up to the maximum", async () => {
    const run = context();
    const { task } = flaky(1, () => busy({ retryAfterMs: 30_000 }));
    const result = retry(FIXED, run, task);
    await run.clock.advance(29_999);
    expect(run.clock.pending).toBe(1);
    await run.clock.advance(1);
    expect(await result).toBe(2);
  });

  it.each([60_001, 1e15, Number.POSITIVE_INFINITY])(
    "gives up at once when the server asks for %d ms",
    async (retryAfterMs) => {
      const run = context();
      const { task, calls } = flaky(1, () => busy({ retryAfterMs }));
      await expect(retry(FIXED, run, task)).rejects.toThrowError(
        code("unavailable"),
      );
      expect(calls()).toBe(1);
      expect(run.waits).toEqual([]);
      const patient = retry(
        { ...FIXED, maxRetryAfterMs: 5 },
        context(),
        flaky(1, () => busy({ retryAfterMs: 6 })).task,
      );
      await expect(patient).rejects.toThrowError(code("unavailable"));
    },
  );

  it("uses its own wait when the one it was given is not a number", async () => {
    const run = context();
    const { task } = flaky(1, () => busy({ retryAfterMs: Number.NaN }));
    const result = retry(FIXED, run, task);
    await run.clock.advance(250);
    expect(await result).toBe(2);
  });

  it("stops while it waits, and drops its listener", async () => {
    const controller = new AbortController();
    const run = { ...context(), signal: controller.signal };
    const { task, calls } = flaky(99, busy);
    const outcome = expect(retry(FIXED, run, task)).rejects.toThrowError(
      code("cancelled"),
    );
    await turn();
    controller.abort();
    await outcome;
    expect(calls()).toBe(1);
    expect(run.clock.pending).toBe(0);
    expect(listeners(controller.signal)).toBe(0);
  });

  it("does not go on forever when the number of attempts is not a number", async () => {
    const { task, calls } = flaky(99, busy);
    await expect(
      retry({ ...FIXED, attempts: Number.NaN }, context(), task),
    ).rejects.toThrowError(code("unavailable"));
    expect(calls()).toBe(1);
  });
});

describe("Semaphore", () => {
  it("never exceeds its permits and gets them all back, under random cancellation", async () => {
    for (let seed = 0; seed < 60; seed += 1) {
      const prng = new Prng(`semaphore-${seed}`);
      const clock = new VirtualClock();
      const permits = 1 + prng.int(4);
      const semaphore = new Semaphore(permits);
      const signals: AbortSignal[] = [];
      let running = 0;
      let peak = 0;
      let finished = 0;
      const jobs = Array.from({ length: 30 }, async () => {
        const controller = new AbortController();
        signals.push(controller.signal);
        const hold = prng.int(5);
        if (prng.chance(0.4)) {
          void clock.sleep(prng.int(12)).then(() => controller.abort());
        }
        await clock.sleep(prng.int(10));
        await semaphore.run(async () => {
          running += 1;
          peak = Math.max(peak, running);
          await clock.sleep(hold);
          running -= 1;
          finished += 1;
          if (prng.chance(0.2)) throw new Error("task");
        }, controller.signal);
      });
      const settled = Promise.allSettled(jobs);
      await clock.advance(1000);
      const cancelled = (await settled).filter(
        (item) =>
          item.status === "rejected" && item.reason instanceof GauntletError,
      ).length;
      const at = `seed semaphore-${seed}`;
      expect(peak, at).toBeLessThanOrEqual(permits);
      expect(semaphore.available, at).toBe(permits);
      expect(finished + cancelled, at).toBe(30);
      for (const signal of signals) expect(listeners(signal), at).toBe(0);
    }
  });

  it("hands a permit over in order and skips a waiter that gave up", async () => {
    const semaphore = new Semaphore(1);
    const release = await semaphore.acquire();
    const order: string[] = [];
    const quitter = new AbortController();
    const wait = (name: string, signal?: AbortSignal) =>
      semaphore.acquire(signal).then((free) => {
        order.push(name);
        free();
      });
    const first = wait("first");
    const second = wait("second", quitter.signal);
    const third = wait("third");
    quitter.abort();
    await expect(second).rejects.toThrowError(code("cancelled"));
    release();
    release();
    await Promise.all([first, third]);
    expect(order).toEqual(["first", "third"]);
    expect(semaphore.available).toBe(1);
  });

  it("does not lose a permit when the abort comes right after the hand-over", async () => {
    const semaphore = new Semaphore(1);
    const release = await semaphore.acquire();
    const controller = new AbortController();
    const waiting = semaphore.acquire(controller.signal);
    release();
    controller.abort();
    (await waiting)();
    expect(semaphore.available).toBe(1);
  });
});

describe("KeyedMutex", () => {
  it("runs one task at a time per key, in order, past failures", async () => {
    const clock = new VirtualClock();
    const mutex = new KeyedMutex();
    const prng = new Prng("mutex");
    const busy = new Set<string>();
    const arrived = new Map<string, number[]>();
    const ran = new Map<string, number[]>();
    const note = (log: Map<string, number[]>, key: string, index: number) =>
      log.set(key, [...(log.get(key) ?? []), index]);
    let widest = 0;
    const jobs = Array.from({ length: 60 }, async (_, index) => {
      const key = `k${index % 3}`;
      const hold = prng.int(4);
      // Some come while others run, and some when the key is free again.
      await clock.sleep(prng.int(60));
      note(arrived, key, index);
      await mutex.run(key, async () => {
        expect(busy.has(key)).toBe(false);
        busy.add(key);
        widest = Math.max(widest, busy.size);
        note(ran, key, index);
        await clock.sleep(hold);
        busy.delete(key);
        if (index % 5 === 0) throw new Error("task");
      });
    });
    const settled = Promise.allSettled(jobs);
    await clock.advance(1000);
    const failed = (await settled).filter((item) => item.status === "rejected");
    expect(failed).toHaveLength(12);
    expect(widest).toBe(3);
    expect(ran).toEqual(arrived);
  });
});

describe("mapLimit", () => {
  it("keeps the order of the results and the limit on running tasks", async () => {
    const clock = new VirtualClock();
    let running = 0;
    let peak = 0;
    const result = mapLimit([5, 1, 4, 2, 3], 2, async (item) => {
      running += 1;
      peak = Math.max(peak, running);
      await clock.sleep(item);
      running -= 1;
      return item * 10;
    });
    await clock.advance(20);
    expect(await result).toEqual([50, 10, 40, 20, 30]);
    expect(peak).toBe(2);
  });

  it("starts nothing after a failure and waits for what is running", async () => {
    const clock = new VirtualClock();
    const events: string[] = [];
    const result = mapLimit([1, 2, 3, 4], 2, async (item) => {
      events.push(`start ${item}`);
      await clock.sleep(item);
      if (item === 1) throw new Error("first");
      events.push(`end ${item}`);
    });
    const outcome = expect(result).rejects.toThrowError("first");
    await clock.advance(10);
    await outcome;
    expect(events).toEqual(["start 1", "start 2", "end 2"]);
  });

  it("refuses a limit that is not a number instead of skipping the work", async () => {
    await expect(
      mapLimit([1], Number.NaN, async (item) => item),
    ).rejects.toThrowError(code("invalid-argument"));
  });
});

describe("AsyncQueue", () => {
  it("wakes every writer when two readers empty it at once", async () => {
    const queue = new AsyncQueue<string>(1);
    const pushes = ["a", "b", "c", "d"].map((item) => queue.push(item));
    const reads = [queue.next(), queue.next(), queue.next(), queue.next()];
    expect((await Promise.all(reads)).map((item) => item.value)).toEqual([
      "a",
      "b",
      "c",
      "d",
    ]);
    await Promise.all(pushes);
  });

  it("keeps the order of pushes when one arrives as a waiting writer wakes", async () => {
    const queue = new AsyncQueue<string>(1);
    const pushes = [queue.push("a"), queue.push("b"), queue.push("c")];
    const first = queue.next();
    pushes.push(queue.push("d"));
    const seen = [(await first).value];
    while (seen.length < 4) seen.push((await queue.next()).value);
    await Promise.all(pushes);
    expect(seen).toEqual(["a", "b", "c", "d"]);
  });

  it("delivers each item once, in order per writer, within its bound", async () => {
    for (let seed = 0; seed < 80; seed += 1) {
      const prng = new Prng(`queue-${seed}`);
      const clock = new VirtualClock();
      const limit = 1 + prng.int(3);
      const queue = new AsyncQueue<[number, number]>(limit);
      const got: [number, number][] = [];
      const writers = Array.from({ length: 3 }, async (_, writer) => {
        for (let index = 0; index < 15; index += 1) {
          if (prng.chance(0.5)) await clock.sleep(prng.int(3));
          await queue.push([writer, index]);
          if (queue.size > limit) throw new Error(`size ${queue.size}`);
        }
      });
      const readers = Array.from({ length: 1 + prng.int(3) }, async () => {
        for await (const item of queue) {
          got.push(item);
          if (prng.chance(0.5)) await clock.sleep(prng.int(3));
        }
      });
      const done = Promise.all(writers).then(() => queue.close());
      await clock.advance(1000);
      expect(got, `seed queue-${seed}`).toHaveLength(45);
      await Promise.all([done, ...readers]);
      for (let writer = 0; writer < 3; writer += 1) {
        const own = got.filter((item) => item[0] === writer);
        expect(own.map((item) => item[1])).toEqual(
          own.map((_, index) => index),
        );
      }
    }
  });

  it("refuses waiting writers on close and still gives what was queued", async () => {
    const queue = new AsyncQueue<number>(1);
    await queue.push(1);
    const late = expect(queue.push(2)).rejects.toThrowError(code("cancelled"));
    queue.close(new Error("source broke"));
    await late;
    expect(await queue.next()).toEqual({ value: 1, done: false });
    await expect(queue.next()).rejects.toThrowError("source broke");
    await expect(queue.push(3)).rejects.toThrowError(code("cancelled"));
  });

  it("refuses a bound that is not a number, which would be no bound", () => {
    expect(() => new AsyncQueue(Number.NaN)).toThrowError(
      code("invalid-argument"),
    );
  });
});
