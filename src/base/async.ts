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
  throwIfAborted(parent);
  const controller = new AbortController();
  const timer = new AbortController();
  const limit = deferred<never>();
  limit.promise.catch(() => {});
  const onAbort = (): void => {
    controller.abort(parent?.reason);
    limit.reject(new GauntletError("cancelled", "the operation was cancelled"));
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
};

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
  const ceiling = Math.min(policy.maxMs, policy.baseMs * 2 ** (attempt - 1));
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
      if (!error.retryable || attempt >= policy.attempts) throw error;
      const asked = error.details.retryAfterMs;
      const wait =
        typeof asked === "number" && asked >= 0
          ? asked
          : backoffMs(policy, attempt, context.prng);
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
  readonly #writers: Deferred<void>[] = [];
  #closed = false;
  #error: unknown;

  constructor(limit = Number.POSITIVE_INFINITY) {
    this.#limit = limit;
  }

  get size(): number {
    return this.#items.length;
  }

  get closed(): boolean {
    return this.#closed;
  }

  async push(item: T): Promise<void> {
    while (!this.#closed && this.#items.length >= this.#limit) {
      const waiter = deferred<void>();
      this.#writers.push(waiter);
      await waiter.promise;
    }
    if (this.#closed)
      throw new GauntletError("cancelled", "the queue is closed");
    const reader = this.#readers.shift();
    if (reader) reader.resolve({ value: item, done: false });
    else this.#items.push(item);
  }

  // What is already queued can still be read.
  close(error?: unknown): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#error = error;
    for (const writer of this.#writers.splice(0)) writer.resolve();
    for (const reader of this.#readers.splice(0)) {
      if (error === undefined) reader.resolve({ value: undefined, done: true });
      else reader.reject(error);
    }
  }

  async next(): Promise<IteratorResult<T>> {
    if (this.#items.length > 0) {
      const value = this.#items.shift() as T;
      this.#writers.shift()?.resolve();
      return { value, done: false };
    }
    if (this.#closed) {
      if (this.#error !== undefined) throw this.#error;
      return { value: undefined, done: true };
    }
    const reader = deferred<IteratorResult<T>>();
    this.#readers.push(reader);
    return reader.promise;
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return { next: () => this.next() };
  }
}
