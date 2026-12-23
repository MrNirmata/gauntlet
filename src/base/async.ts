import type { Clock } from "./clock.ts";
import { GauntletError, toGauntletError } from "./errors.ts";
import type { Prng } from "./prng.ts";

export type Deferred<T> = {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
};

export function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new GauntletError("cancelled", "the operation was cancelled", {
      cause: signal.reason,
    });
  }
}

// Runs task with a signal that aborts at the limit or with the parent. The
// returned promise settles at the limit even when the task ignores its
// signal, and a late rejection of that task is not unhandled.
export async function withDeadline<T>(
  clock: Clock,
  ms: number,
  parent: AbortSignal | undefined,
  task: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  // clock.sleep refuses such a delay, and its refusal is not seen below.
  if (!Number.isFinite(ms)) {
    throw new GauntletError("invalid-argument", `a deadline of ${ms}ms`);
  }
  throwIfAborted(parent);
  const controller = new AbortController();
  const timer = new AbortController();
  const limit = deferred<never>();
  limit.promise.catch(() => {});
  const onAbort = (): void => {
    // First, so that the caller sees this and not what the task makes of its
    // signal.
    limit.reject(
      new GauntletError("cancelled", "the operation was cancelled", {
        cause: parent?.reason,
      }),
    );
    controller.abort(parent?.reason);
  };
  parent?.addEventListener("abort", onAbort, { once: true });
  clock.sleep(ms, timer.signal).then(
    () => {
      const error = new GauntletError("timeout", `timed out after ${ms}ms`);
      limit.reject(error);
      controller.abort(error);
    },
    () => {},
  );
  try {
    const running = task(controller.signal);
    running.catch(() => {});
    return await Promise.race([running, limit.promise]);
  } finally {
    timer.abort();
    parent?.removeEventListener("abort", onAbort);
  }
}

export type RetryPolicy = {
  readonly attempts: number;
  readonly baseMs: number;
  readonly maxMs: number;
  // Share of each wait that is random, 0 to 1. 1 is full jitter.
  readonly jitter: number;
  // The longest wait a server may ask for. Asked for more, retry fails with
  // the server's error: it cannot wait that long and must not come back
  // early. DEFAULT_MAX_RETRY_AFTER_MS when absent.
  readonly maxRetryAfterMs?: number;
};

export const DEFAULT_MAX_RETRY_AFTER_MS = 60_000;

export const DEFAULT_RETRY: RetryPolicy = {
  attempts: 4,
  baseMs: 250,
  maxMs: 10_000,
  jitter: 1,
};

export function backoffMs(
  policy: RetryPolicy,
  attempt: number,
  prng: Prng,
): number {
  // The exponent stops before 2 ** n is Infinity, and 0 * Infinity is NaN.
  const factor = 2 ** Math.min(attempt - 1, 1000);
  const ceiling = Math.min(policy.maxMs, policy.baseMs * factor);
  return ceiling * (1 - policy.jitter) + ceiling * policy.jitter * prng.next();
}

export type RetryContext = {
  readonly clock: Clock;
  readonly prng: Prng;
  readonly signal?: AbortSignal;
  onRetry?(attempt: number, waitMs: number, error: GauntletError): void;
};

// Retries only what says it can be retried. A server that names a wait in
// details.retryAfterMs gets that wait and not the computed one.
export async function retry<T>(
  policy: RetryPolicy,
  context: RetryContext,
  task: (attempt: number) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    throwIfAborted(context.signal);
    try {
      return await task(attempt);
    } catch (caught) {
      const error = toGauntletError(caught);
      // Written so that a limit of NaN stops at the first failure.
      if (!error.retryable || !(attempt < policy.attempts)) throw error;
      const asked = error.details.retryAfterMs;
      let wait: number;
      if (typeof asked === "number" && asked >= 0) {
        const most = policy.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS;
        if (!(asked <= most)) throw error;
        wait = asked;
      } else {
        wait = backoffMs(policy, attempt, context.prng);
      }
      context.onRetry?.(attempt, wait, error);
      await context.clock.sleep(wait, context.signal);
    }
  }
}

// First come, first served.
export class Semaphore {
  #free: number;
  readonly #waiting: (() => void)[] = [];

  constructor(permits: number) {
    if (!Number.isInteger(permits) || permits < 1) {
      throw new GauntletError("invalid-argument", "permits must be at least 1");
    }
    this.#free = permits;
  }

  get available(): number {
    return this.#free;
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    throwIfAborted(signal);
    if (this.#free > 0) {
      this.#free -= 1;
    } else {
      await new Promise<void>((resolve, reject) => {
        const wake = (): void => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = (): void => {
          const index = this.#waiting.indexOf(wake);
          if (index !== -1) this.#waiting.splice(index, 1);
          reject(
            new GauntletError("cancelled", "stopped waiting for a permit"),
          );
        };
        this.#waiting.push(wake);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.#waiting.shift();
      // The permit goes to the next in line and is never free in between.
      if (next) next();
      else this.#free += 1;
    };
  }

  async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(signal);
    try {
      return await task();
    } finally {
      release();
    }
  }
}

// Runs one task at a time per key, in the order they arrived.
export class KeyedMutex {
  readonly #tails = new Map<string, Promise<void>>();

  async run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const before = this.#tails.get(key) ?? Promise.resolve();
    const done = deferred<void>();
    const tail = before.then(() => done.promise);
    this.#tails.set(key, tail);
    await before;
    try {
      return await task();
    } finally {
      done.resolve();
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    }
  }
}

export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (Number.isNaN(limit)) {
    throw new GauntletError("invalid-argument", "the limit is not a number");
  }
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const index = next;
      next += 1;
      try {
        results[index] = await task(items[index] as T, index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  const count = Math.max(1, Math.min(limit, items.length));
  const settled = await Promise.allSettled(
    Array.from({ length: count }, worker),
  );
  for (const outcome of settled) {
    if (outcome.status === "rejected") throw outcome.reason;
  }
  return results;
}

// A queue with a bound. push waits when it is full, so a slow reader slows
// the writer and does not fill memory.
export class AsyncQueue<T> implements AsyncIterable<T> {
  readonly #items: T[] = [];
  readonly #limit: number;
  readonly #readers: Deferred<IteratorResult<T>>[] = [];
  // A waiting writer keeps its item here. The reader that makes room moves
  // it, so no later push gets in between, and no writer is woken to find that
  // its place is gone.
  readonly #writers: { readonly item: T; readonly done: Deferred<void> }[] = [];
  #closed = false;
  #error: unknown;

  constructor(limit = Number.POSITIVE_INFINITY) {
    if (!(limit >= 1)) {
      throw new GauntletError("invalid-argument", "a queue holds at least 1");
    }
    this.#limit = limit;
  }

  get size(): number {
    return this.#items.length;
  }

  get closed(): boolean {
    return this.#closed;
  }

  async push(item: T): Promise<void> {
    if (this.#closed) throw closedError();
    const reader = this.#readers.shift();
    if (reader) {
      reader.resolve({ value: item, done: false });
    } else if (this.#items.length < this.#limit) {
      this.#items.push(item);
    } else {
      const done = deferred<void>();
      this.#writers.push({ item, done });
      await done.promise;
    }
  }

  // What is already queued can still be read.
  close(error?: unknown): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#error = error;
    for (const writer of this.#writers.splice(0)) {
      writer.done.reject(closedError());
    }
    for (const reader of this.#readers.splice(0)) {
      if (error === undefined) reader.resolve({ value: undefined, done: true });
      else reader.reject(error);
    }
  }

  // Not async, which would let a reader that waited resume some turns later
  // than one that asked after it and found an item.
  next(): Promise<IteratorResult<T>> {
    if (this.#items.length > 0) {
      const value = this.#items.shift() as T;
      const writer = this.#writers.shift();
      if (writer) {
        this.#items.push(writer.item);
        writer.done.resolve();
      }
      return Promise.resolve({ value, done: false });
    }
    if (this.#closed) {
      return this.#error === undefined
        ? Promise.resolve({ value: undefined, done: true })
        : Promise.reject(this.#error);
    }
    const reader = deferred<IteratorResult<T>>();
    this.#readers.push(reader);
    return reader.promise;
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return { next: () => this.next() };
  }
}

function closedError(): GauntletError {
  return new GauntletError("cancelled", "the queue is closed");
}
