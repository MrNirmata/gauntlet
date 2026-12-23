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

export const systemClock: Clock = {
  now: () => Date.now(),
  monotonic: () => performance.now(),
  sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new GauntletError("cancelled", "sleep was cancelled"));
        return;
      }
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(new GauntletError("cancelled", "sleep was cancelled"));
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  },
};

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
    this.#now = startMs;
    this.#origin = startMs;
  }

  now(): number {
    return this.#now;
  }

  monotonic(): number {
    return this.#now - this.#origin;
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new GauntletError("cancelled", "sleep was cancelled"));
        return;
      }
      if (ms <= 0) {
        resolve();
        return;
      }
      const onAbort = (): void => {
        this.#sleepers = this.#sleepers.filter((item) => item !== sleeper);
        reject(new GauntletError("cancelled", "sleep was cancelled"));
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
    this.#now = target;
  }

  advance(ms: number): Promise<void> {
    return this.advanceTo(this.#now + ms);
  }

  // Moves time without giving anyone a turn. For a loop that owns the clock
  // and has no sleepers.
  set(target: number): void {
    if (target < this.#now) {
      throw new GauntletError("invalid-argument", "time cannot go back");
    }
    this.#now = target;
  }
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
