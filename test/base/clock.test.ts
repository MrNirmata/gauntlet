import { getEventListeners } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Prng, systemClock, VirtualClock } from "../../src/base/index.ts";

const INVALID = expect.objectContaining({ code: "invalid-argument" });
const CANCELLED = expect.objectContaining({ code: "cancelled" });

describe("VirtualClock", () => {
  it("wakes sleepers by deadline, and equal deadlines by arrival", async () => {
    for (let seed = 0; seed < 100; seed += 1) {
      const prng = new Prng(`clock-${seed}`);
      const clock = new VirtualClock(1000);
      const woken: [number, number][] = [];
      const waits = Array.from({ length: 20 }, () => 1 + prng.int(6));
      waits.forEach((ms, index) => {
        void clock.sleep(ms).then(() => woken.push([clock.now(), index]));
      });
      while (clock.pending > 0) await clock.advance(1 + prng.int(4));
      const expected = waits
        .map((ms, index): [number, number] => [1000 + ms, index])
        .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      expect(woken, `seed clock-${seed}`).toEqual(expected);
    }
  });

  it("wakes a sleeper that sleeps again inside the same window", async () => {
    const clock = new VirtualClock();
    const ticks: number[] = [];
    const loop = (async () => {
      for (let index = 0; index < 4; index += 1) {
        await clock.sleep(10);
        ticks.push(clock.now());
      }
    })();
    void clock.sleep(25).then(() => ticks.push(-clock.now()));
    await clock.advance(40);
    await loop;
    expect(ticks).toEqual([10, 20, -25, 30, 40]);
  });

  it("never goes back when two callers advance it at once", async () => {
    const clock = new VirtualClock();
    const seen: number[] = [];
    void clock.sleep(5).then(() => seen.push(clock.now()));
    await Promise.all([clock.advanceTo(10), clock.advanceTo(20)]);
    expect(clock.now()).toBe(20);
    expect(seen).toEqual([5]);
    await expect(clock.advanceTo(19)).rejects.toThrowError(INVALID);
    expect(() => clock.set(19)).toThrowError(INVALID);
  });

  it("refuses a time that is not a number", async () => {
    const clock = new VirtualClock();
    await expect(clock.sleep(Number.NaN)).rejects.toThrowError(INVALID);
    await expect(clock.advanceTo(Number.NaN)).rejects.toThrowError(INVALID);
    expect(() => clock.set(Number.NaN)).toThrowError(INVALID);
    expect(() => new VirtualClock(Number.NaN)).toThrowError(INVALID);
    expect(clock.now()).toBe(0);
  });

  it("forgets a cancelled sleeper and its listener", async () => {
    const clock = new VirtualClock();
    const controller = new AbortController();
    const cut = clock.sleep(10, controller.signal);
    const kept = clock.sleep(10);
    controller.abort();
    await expect(cut).rejects.toThrowError(CANCELLED);
    expect(clock.pending).toBe(1);
    await clock.advance(10);
    await kept;
    const signal = new AbortController().signal;
    const done = clock.sleep(1, signal);
    expect(getEventListeners(signal, "abort")).toHaveLength(1);
    await clock.advance(1);
    await done;
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
    await expect(clock.sleep(0, AbortSignal.abort())).rejects.toThrowError(
      CANCELLED,
    );
  });
});

describe("systemClock.sleep", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits out a delay longer than one timer can hold", async () => {
    vi.useFakeTimers();
    const month = 30 * 24 * 3600 * 1000;
    let woke = false;
    void systemClock.sleep(month).then(() => {
      woke = true;
    });
    await vi.advanceTimersByTimeAsync(month - 1);
    expect(woke).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(woke).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("can be cancelled in the second link of a long delay", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const slept = systemClock.sleep(2 ** 32, controller.signal);
    const outcome = expect(slept).rejects.toThrowError(CANCELLED);
    await vi.advanceTimersByTimeAsync(2 ** 31 + 5);
    controller.abort();
    await outcome;
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  it("refuses a delay that is not finite", async () => {
    for (const ms of [Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(systemClock.sleep(ms)).rejects.toThrowError(INVALID);
    }
  });
});
