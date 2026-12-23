import { GauntletError } from "./errors.ts";

// Nothing outside this file reads the wall clock. A module that needs time
// takes a Clock, so a simulation, a replay, and a test all run on the time
// they say they run on.
export type Clock = {
  // Milliseconds since the epoch.
  now(): number;
  // Milliseconds from an arbitrary origin. It never goes back.
  monotonic(): number;
  // Rejects with a "cancelled" error when the signal aborts.
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
};

// setTimeout holds the delay in 32 bits and fires at once when it does not
// fit. A longer sleep is several timers, one after the other.
const MAX_TIMER_MS = 2 ** 31 - 1;

export const systemClock: Clock = {
  now: () => Date.now(),
  monotonic: () => performance.now(),
  async sleep(ms, signal) {
    requireFinite(ms, "a delay");
    let left = ms;
    while (left > MAX_TIMER_MS) {
      await oneTimer(MAX_TIMER_MS, signal);
      left -= MAX_TIMER_MS;
    }
    await oneTimer(left, signal);
  },
};

function oneTimer(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(cancelled(signal));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(cancelled(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function cancelled(signal: AbortSignal | undefined): GauntletError {
  return new GauntletError("cancelled", "sleep was cancelled", {
    cause: signal?.reason,
  });
}

// NaN compares false with everything, so a sleeper due at NaN wakes at once
// and takes the clock with it.
function requireFinite(value: number, what: string): void {
  if (!Number.isFinite(value)) {
    throw new GauntletError("invalid-argument", `${what} of ${value} ms`);
  }
}

type Sleeper = {
  readonly at: number;
  readonly order: number;
  wake(): void;
};

// Time that moves only when it is told to.
export class VirtualClock implements Clock {
  #now: number;
  readonly #origin: number;
  #order = 0;
  #sleepers: Sleeper[] = [];

  constructor(startMs = 0) {
    requireFinite(startMs, "a start");
    this.#now = startMs;
    this.#origin = startMs;
  }

  now(): number {
    return this.#now;
  }

  monotonic(): number {
    return this.#now - this.#origin;
  }

  async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    requireFinite(ms, "a delay");
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(cancelled(signal));
        return;
      }
      if (ms <= 0) {
        resolve();
        return;
      }
      const onAbort = (): void => {
        this.#sleepers = this.#sleepers.filter((item) => item !== sleeper);
        reject(cancelled(signal));
      };
      const sleeper: Sleeper = {
        at: this.#now + ms,
        order: this.#order++,
        wake: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
      };
      this.#sleepers.push(sleeper);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  get pending(): number {
    return this.#sleepers.length;
  }

  // Sleepers wake in order of their deadline, and each one gets to run before
  // the next wakes. A sleeper that sleeps again inside the window is woken
  // again inside it.
  async advanceTo(target: number): Promise<void> {
    requireFinite(target, "a target");
    if (target < this.#now) {
      throw new GauntletError("invalid-argument", "time cannot go back");
    }
    await settle();
    for (;;) {
      let next: Sleeper | undefined;
      for (const item of this.#sleepers) {
        if (item.at > target) continue;
        if (
          next === undefined ||
          item.at < next.at ||
          (item.at === next.at && item.order < next.order)
        ) {
          next = item;
        }
      }
      if (next === undefined) break;
      this.#sleepers = this.#sleepers.filter((item) => item !== next);
      this.#now = Math.max(this.#now, next.at);
      next.wake();
      await settle();
    }
    // Another caller may have moved time further while this one waited.
    this.#now = Math.max(this.#now, target);
  }

  advance(ms: number): Promise<void> {
    return this.advanceTo(this.#now + ms);
  }

  // Moves time without giving anyone a turn. For a loop that owns the clock
  // and has no sleepers.
  set(target: number): void {
    requireFinite(target, "a target");
    if (target < this.#now) {
      throw new GauntletError("invalid-argument", "time cannot go back");
    }
    this.#now = target;
  }
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
