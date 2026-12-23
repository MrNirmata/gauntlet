import { type Deferred, deferred } from "../base/async.ts";
import type { Clock } from "../base/clock.ts";
import { GauntletError } from "../base/errors.ts";
import { abortError } from "./http.ts";

// Settles with the promise or with the abort, whichever is first. The
// listener goes away with it: one signal lives through every event of a long
// stream.
export function abortable<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => reject(abortError(signal));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

// Runs a sleep that is given up as soon as the other promise settles.
// undefined is the end of the sleep.
export async function within<T>(
  clock: Clock,
  ms: number,
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<{ readonly value: T } | undefined> {
  const timer = new AbortController();
  try {
    return await abortable(
      Promise.race([
        promise.then((value) => ({ value })),
        clock.sleep(ms, timer.signal).then(
          () => undefined,
          () => undefined,
        ),
      ]),
      signal,
    );
  } finally {
    timer.abort();
  }
}

// Full at the start and refilled without steps, which is how the providers
// describe their own limits. First come, first served: a large request at the
// head is not starved by small ones behind it.
export class TokenBucket {
  readonly #clock: Clock;
  readonly #capacity: number;
  #level: number;
  #filledAt: number;
  #tail: Promise<void> = Promise.resolve();
  #credited: Deferred<void> = deferred();

  constructor(perMinute: number, clock: Clock) {
    if (!(perMinute > 0) || !Number.isFinite(perMinute)) {
      throw new GauntletError(
        "invalid-config",
        "a limit per minute must be a positive number",
      );
    }
    this.#clock = clock;
    this.#capacity = perMinute;
    this.#level = perMinute;
    this.#filledAt = clock.monotonic();
  }

  // Returns what was taken. A request larger than the bucket takes all of
  // it: it can never be paid in full, and the provider decides about it.
  async take(amount: number, signal: AbortSignal): Promise<number> {
    const wanted = Math.min(amount, this.#capacity);
    const before = this.#tail;
    const turn = deferred<void>();
    this.#tail = before.then(() => turn.promise);
    try {
      await abortable(before, signal);
      for (;;) {
        this.#refill();
        // What rounding leaves out is less than any token.
        if (this.#level >= wanted - 1e-6) {
          this.#level -= wanted;
          return wanted;
        }
        const wait = ((wanted - this.#level) * 60_000) / this.#capacity;
        await within(
          this.#clock,
          Math.ceil(wait),
          this.#credited.promise,
          signal,
        );
      }
    } finally {
      turn.resolve();
    }
  }

  // Gives back, or with a negative amount takes what an estimate missed. The
  // level can go below zero, and the next request waits that out.
  credit(amount: number): void {
    this.#refill();
    this.#level = Math.min(this.#capacity, this.#level + amount);
    const waiting = this.#credited;
    this.#credited = deferred();
    waiting.resolve();
  }

  #refill(): void {
    const now = this.#clock.monotonic();
    const gained = ((now - this.#filledAt) * this.#capacity) / 60_000;
    this.#level = Math.min(this.#capacity, this.#level + gained);
    this.#filledAt = now;
  }
}

export type BreakerPolicy = {
  // Failures in a row that open it.
  readonly failures: number;
  readonly openMs: number;
  // Calls let through at a time once openMs has passed. That many successes
  // close it, and one failure opens it again.
  readonly probes: number;
};

export type BreakerState = "closed" | "open" | "half-open";

// Whether the call says anything about the health of the provider. A
// cancelled call says nothing.
export type Verdict = "healthy" | "failing" | "unknown";

export class Breaker {
  readonly #policy: BreakerPolicy;
  readonly #clock: Clock;
  readonly #onChange: (state: BreakerState) => void;
  #state: BreakerState = "closed";
  // Counts the changes of state. A call that started before the last one is
  // old news, and its verdict is dropped.
  #era = 0;
  #failures = 0;
  #successes = 0;
  #inFlight = 0;
  #openedAt = 0;

  constructor(
    policy: BreakerPolicy,
    clock: Clock,
    onChange: (state: BreakerState) => void,
  ) {
    this.#policy = policy;
    this.#clock = clock;
    this.#onChange = onChange;
  }

  // How long the breaker still refuses, or undefined when it lets a call in.
  // 0 is a half-open breaker whose probes are all out.
  refusal(): number | undefined {
    if (this.#state === "open") {
      const left =
        this.#openedAt + this.#policy.openMs - this.#clock.monotonic();
      if (left > 0) return left;
      this.#change("half-open");
    }
    if (this.#state === "closed") return undefined;
    return this.#inFlight + this.#successes < this.#policy.probes
      ? undefined
      : 0;
  }

  // Call after refusal() said undefined. The verdict counts once.
  enter(): (verdict: Verdict) => void {
    const era = this.#era;
    let settled = false;
    this.#inFlight += 1;
    return (verdict) => {
      if (settled || era !== this.#era) return;
      settled = true;
      this.#inFlight -= 1;
      if (verdict === "failing") {
        this.#failures += 1;
        if (
          this.#state === "half-open" ||
          this.#failures >= this.#policy.failures
        ) {
          this.#openedAt = this.#clock.monotonic();
          this.#change("open");
        }
      } else if (verdict === "healthy") {
        this.#failures = 0;
        this.#successes += 1;
        if (
          this.#state === "half-open" &&
          this.#successes >= this.#policy.probes
        ) {
          this.#change("closed");
        }
      }
    };
  }

  #change(state: BreakerState): void {
    this.#state = state;
    this.#era += 1;
    this.#failures = 0;
    this.#successes = 0;
    this.#inFlight = 0;
    this.#onChange(state);
  }
}
