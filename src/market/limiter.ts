import { Semaphore } from "../base/async.ts";
import type { Clock } from "../base/clock.ts";
import { GauntletError } from "../base/errors.ts";

export type Reservation = {
  // Replaces the reserved weight by what the request turned out to cost.
  settle(weight: number): void;
};

type Entry = { weight: number; at: number | undefined };

export type WeightLimiterOptions = {
  readonly clock: Clock;
  readonly budget: number;
  readonly windowMs: number;
  // Callers that may wait at once. One more is refused.
  readonly maxWaiting?: number;
};

const DEFAULT_MAX_WAITING = 1024;

// At most `budget` weight in any window, not on average: a token bucket that
// starts full lets twice its budget through in the first window. A request
// counts from the moment it is reserved until a window after it is settled,
// because the server may have counted it at any time in between.
export class WeightLimiter {
  readonly #clock: Clock;
  readonly #budget: number;
  readonly #windowMs: number;
  readonly #maxWaiting: number;
  readonly #turn = new Semaphore(1);
  #entries: Entry[] = [];
  #waiting = 0;
  #wake: (() => void) | undefined;

  constructor(options: WeightLimiterOptions) {
    if (!(options.budget > 0) || !(options.windowMs > 0)) {
      throw new GauntletError(
        "invalid-argument",
        "a limiter needs a positive budget and window",
      );
    }
    this.#clock = options.clock;
    this.#budget = options.budget;
    this.#windowMs = options.windowMs;
    this.#maxWaiting = options.maxWaiting ?? DEFAULT_MAX_WAITING;
  }

  get used(): number {
    this.#expire();
    return this.#entries.reduce((total, entry) => total + entry.weight, 0);
  }

  async reserve(weight: number, signal?: AbortSignal): Promise<Reservation> {
    if (!(weight >= 0) || weight > this.#budget) {
      throw new GauntletError(
        "limit-exceeded",
        `a request of weight ${weight} does not fit a budget of ${this.#budget}`,
      );
    }
    if (this.#waiting >= this.#maxWaiting) {
      throw new GauntletError(
        "limit-exceeded",
        `${this.#waiting} requests already wait for the rate limit`,
      );
    }
    this.#waiting += 1;
    try {
      return await this.#turn.run(async () => {
        while (this.used + weight > this.#budget) await this.#change(signal);
        const entry: Entry = { weight, at: undefined };
        this.#entries.push(entry);
        return {
          settle: (actual) => {
            if (entry.at !== undefined) return;
            entry.weight = Math.max(0, actual);
            entry.at = this.#clock.monotonic();
            this.#wake?.();
          },
        };
      }, signal);
    } finally {
      this.#waiting -= 1;
    }
  }

  // Until the oldest settled entry leaves the window or another one settles.
  async #change(signal: AbortSignal | undefined): Promise<void> {
    const now = this.#clock.monotonic();
    let next = Number.POSITIVE_INFINITY;
    for (const { at } of this.#entries) {
      if (at !== undefined) next = Math.min(next, at + this.#windowMs - now);
    }
    const timer = new AbortController();
    const stop = signal
      ? AbortSignal.any([signal, timer.signal])
      : timer.signal;
    const settled = new Promise<void>((resolve) => {
      this.#wake = resolve;
    });
    const wait = Number.isFinite(next) ? Math.max(1, next) : this.#windowMs;
    const slept = this.#clock.sleep(wait, stop);
    slept.catch(() => {});
    try {
      await Promise.race([settled, slept]);
    } finally {
      this.#wake = undefined;
      timer.abort();
    }
  }

  #expire(): void {
    const edge = this.#clock.monotonic() - this.#windowMs;
    this.#entries = this.#entries.filter(
      ({ at }) => at === undefined || at > edge,
    );
  }
}
