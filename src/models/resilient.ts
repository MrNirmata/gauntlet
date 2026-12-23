import {
  backoffMs,
  DEFAULT_MAX_RETRY_AFTER_MS,
  DEFAULT_RETRY,
  type RetryPolicy,
  Semaphore,
} from "../base/async.ts";
import type { Clock } from "../base/clock.ts";
import {
  type ErrorCode,
  GauntletError,
  toGauntletError,
} from "../base/errors.ts";
import type { Prng } from "../base/prng.ts";
import { noteActivity, watchActivity } from "./activity.ts";
import { failure } from "./failure.ts";
import { abortError } from "./http.ts";
import {
  abortable,
  Breaker,
  type BreakerPolicy,
  type BreakerState,
  TokenBucket,
  type Verdict,
  within,
} from "./limits.ts";
import type { ModelClient, ModelEvent, ModelRequest, Usage } from "./types.ts";

export type ModelMetric =
  | {
      readonly type: "attempt";
      readonly client: string;
      readonly attempt: number;
      // Waiting for a permit and for the limits per minute.
      readonly queuedMs: number;
      readonly durationMs: number;
      // undefined when nothing came.
      readonly firstByteMs: number | undefined;
      readonly outcome: "ok" | "error" | "abandoned";
      readonly code?: ErrorCode;
      readonly kind?: string;
      readonly usage?: Usage;
    }
  | {
      readonly type: "retry";
      readonly client: string;
      readonly attempt: number;
      readonly waitMs: number;
      readonly code: ErrorCode;
    }
  | { readonly type: "fallback"; readonly from: string; readonly to: string }
  | {
      readonly type: "breaker";
      readonly client: string;
      readonly state: BreakerState;
    };

export type ResilientOptions = {
  readonly clock: Clock;
  readonly prng: Prng;
  readonly retry?: RetryPolicy;
  // From the call to the end of the response, with every wait and attempt.
  readonly totalMs?: number;
  // For streams, by attempt. Any byte counts, a ping included.
  readonly firstByteMs?: number;
  readonly idleMs?: number;
  // The rest is for each client, the fallbacks included.
  readonly maxConcurrent?: number;
  // Calls that wait for a permit. One more is refused.
  readonly maxQueued?: number;
  readonly requestsPerMinute?: number;
  readonly tokensPerMinute?: number;
  readonly breaker?: BreakerPolicy;
  readonly fallbacks?: readonly ModelClient[];
  // Must not throw. When it does, the error is dropped: a counter that is
  // broken does not break the call.
  readonly onMetric?: (metric: ModelMetric) => void;
};

const DEFAULTS = {
  totalMs: 600_000,
  firstByteMs: 120_000,
  idleMs: 60_000,
  maxConcurrent: 8,
  maxQueued: 1000,
} as const;
const DEFAULT_BREAKER: BreakerPolicy = {
  failures: 5,
  openMs: 30_000,
  probes: 1,
};

type Mode = "generate" | "stream";

export function resilientClient(
  client: ModelClient,
  options: ResilientOptions,
): ModelClient {
  const settings = readSettings(options);
  const lanes = [client, ...(options.fallbacks ?? [])].map(
    (item) => new Lane(item, settings),
  );
  // Which client a response came from. Its price is the one that counts.
  const origin = new WeakMap<Usage, ModelClient>();
  const run = (request: ModelRequest, mode: Mode, parent?: AbortSignal) =>
    runCall(lanes, settings, request, mode, parent, origin);
  return {
    id: client.id,
    async generate(request, signal) {
      for await (const event of run(request, "generate", signal)) {
        if (event.type === "done") return event.response;
      }
      throw new GauntletError("internal", "a call ended without a result");
    },
    stream: (request, signal) => run(request, "stream", signal),
    cost(usage) {
      const source = origin.get(usage) ?? (lanes.length === 1 ? client : null);
      return source?.cost(usage);
    },
  };
}

type Settings = Required<
  Omit<
    ResilientOptions,
    "fallbacks" | "requestsPerMinute" | "tokensPerMinute" | "onMetric"
  >
> &
  Pick<ResilientOptions, "requestsPerMinute" | "tokensPerMinute"> & {
    emit(metric: ModelMetric): void;
  };

function readSettings(options: ResilientOptions): Settings {
  const settings: Settings = {
    ...DEFAULTS,
    retry: DEFAULT_RETRY,
    breaker: DEFAULT_BREAKER,
    ...options,
    emit(metric) {
      try {
        options.onMetric?.(metric);
      } catch {
        // See onMetric.
      }
    },
  };
  const { retry, breaker } = settings;
  const whole = {
    totalMs: settings.totalMs,
    firstByteMs: settings.firstByteMs,
    idleMs: settings.idleMs,
    maxConcurrent: settings.maxConcurrent,
    maxQueued: settings.maxQueued,
    "retry.attempts": retry.attempts,
    "retry.baseMs": retry.baseMs,
    "retry.maxMs": retry.maxMs,
    "retry.maxRetryAfterMs":
      retry.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS,
    "breaker.failures": breaker.failures,
    "breaker.openMs": breaker.openMs,
    "breaker.probes": breaker.probes,
  };
  for (const [name, value] of Object.entries(whole)) {
    const least = /Queued|AfterMs|baseMs/.test(name) ? 0 : 1;
    if (!Number.isSafeInteger(value) || value < least) {
      throw new GauntletError(
        "invalid-config",
        `${name} must be a whole number, ${least} or more`,
      );
    }
  }
  return settings;
}

async function* runCall(
  lanes: readonly Lane[],
  settings: Settings,
  request: ModelRequest,
  mode: Mode,
  parent: AbortSignal | undefined,
  origin: WeakMap<Usage, ModelClient>,
): AsyncGenerator<ModelEvent, void, void> {
  const { clock, emit } = settings;
  const scope = openScope(clock, settings.totalMs, parent);
  const { signal } = scope;
  try {
    for (const [position, lane] of lanes.entries()) {
      for (let attempt = 1; ; attempt += 1) {
        let delivered = false;
        let error: GauntletError;
        try {
          for await (const event of lane.attempt(
            request,
            mode,
            attempt,
            signal,
          )) {
            if (event.type === "done") {
              origin.set(event.response.usage, lane.client);
            }
            delivered = true;
            yield event;
            if (event.type === "done") return;
          }
          throw new GauntletError("internal", "an attempt ended in silence");
        } catch (caught) {
          error = signal.aborted ? abortError(signal) : toGauntletError(caught);
        }
        // The caller has acted on half an answer. A second one from the start
        // would be joined to it.
        if (delivered) throw afterOutput(error);
        if (signal.aborted) throw error;
        const waitMs = retryWait(settings, error, attempt);
        if (waitMs !== undefined) {
          emit({
            type: "retry",
            client: lane.client.id,
            attempt,
            waitMs,
            code: error.code,
          });
          await abortable(clock.sleep(waitMs, signal), signal);
          continue;
        }
        const next = lanes[position + 1];
        if (!next || !mayFallBack(error)) throw error;
        emit({ type: "fallback", from: lane.client.id, to: next.client.id });
        break;
      }
    }
  } finally {
    scope.close();
  }
}

// How long to wait before the same client is asked again, or undefined when
// it is not.
function retryWait(
  settings: Settings,
  error: GauntletError,
  attempt: number,
): number | undefined {
  const { retry, prng } = settings;
  if (!error.retryable || attempt >= retry.attempts) return undefined;
  if (error.details.kind === "circuit-open") return undefined;
  const asked = error.details.retryAfterMs;
  if (typeof asked !== "number") {
    return Math.ceil(backoffMs(retry, attempt, prng));
  }
  // It cannot be waited out, and coming back early is what it asks not to do.
  if (asked > (retry.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS)) {
    return undefined;
  }
  // Never earlier than asked, and not all callers at the same moment.
  return Math.ceil(asked + prng.next() * retry.baseMs);
}

// Another client can do something about a provider that is down or an account
// that is spent. A request that is wrong is wrong there too, and a refused
// key should be seen and not worked around.
function mayFallBack(error: GauntletError): boolean {
  return error.retryable || error.details.kind === "quota";
}

function afterOutput(error: GauntletError): GauntletError {
  return new GauntletError(error.code, error.message, {
    cause: error,
    retryable: error.retryable,
    details: { ...error.details, outputDelivered: true },
  });
}

type Scope = { readonly signal: AbortSignal; close(): void };

// One signal for everything a call does. Its reason is always a
// GauntletError that says why the call ended.
function openScope(
  clock: Clock,
  totalMs: number,
  parent: AbortSignal | undefined,
): Scope {
  const controller = new AbortController();
  const timer = new AbortController();
  const onAbort = (): void => {
    if (parent) controller.abort(abortError(parent));
  };
  if (parent?.aborted) onAbort();
  else parent?.addEventListener("abort", onAbort, { once: true });
  clock.sleep(totalMs, timer.signal).then(
    () =>
      controller.abort(
        new GauntletError("timeout", `the call took more than ${totalMs}ms`, {
          details: { kind: "total-timeout" },
        }),
      ),
    () => {},
  );
  // A wrapper around this client may be watching the signal it passed.
  watchActivity(controller.signal, () => noteActivity(parent));
  return {
    signal: controller.signal,
    close() {
      timer.abort();
      parent?.removeEventListener("abort", onAbort);
    },
  };
}

// One client with its own limits and breaker.
class Lane {
  readonly client: ModelClient;
  readonly #settings: Settings;
  readonly #permits: Semaphore;
  readonly #requests: TokenBucket | undefined;
  readonly #tokens: TokenBucket | undefined;
  readonly #breaker: Breaker;
  #queued = 0;

  constructor(client: ModelClient, settings: Settings) {
    const { clock, requestsPerMinute, tokensPerMinute } = settings;
    this.client = client;
    this.#settings = settings;
    this.#permits = new Semaphore(settings.maxConcurrent);
    this.#requests =
      requestsPerMinute === undefined
        ? undefined
        : new TokenBucket(requestsPerMinute, clock);
    this.#tokens =
      tokensPerMinute === undefined
        ? undefined
        : new TokenBucket(tokensPerMinute, clock);
    this.#breaker = new Breaker(settings.breaker, clock, (state) =>
      settings.emit({ type: "breaker", client: client.id, state }),
    );
  }

  async *attempt(
    request: ModelRequest,
    mode: Mode,
    attempt: number,
    signal: AbortSignal,
  ): AsyncGenerator<ModelEvent, void, void> {
    const { clock, emit } = this.#settings;
    const arrived = clock.monotonic();
    const pass = await this.#enter(request, signal);
    const started = clock.monotonic();
    const controller = new AbortController();
    const onAbort = (): void => controller.abort(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    const watch: Watch = { started, first: undefined, last: started };
    const active = (): void => {
      watch.last = clock.monotonic();
      watch.first ??= watch.last;
      noteActivity(signal);
    };
    watchActivity(controller.signal, active);
    let closed = false;
    const close = (
      outcome: "ok" | "error" | "abandoned",
      error?: GauntletError,
      usage?: Usage,
    ): void => {
      if (closed) return;
      closed = true;
      signal.removeEventListener("abort", onAbort);
      controller.abort(
        error ?? new GauntletError("cancelled", "the call ended"),
      );
      pass.leave(outcome === "ok" ? "healthy" : verdictOn(error), usage);
      const kind = error?.details.kind;
      emit({
        type: "attempt",
        client: this.client.id,
        attempt,
        queuedMs: started - arrived,
        durationMs: clock.monotonic() - started,
        firstByteMs:
          watch.first === undefined ? undefined : watch.first - started,
        outcome,
        ...(error ? { code: error.code } : {}),
        ...(typeof kind === "string" ? { kind } : {}),
        ...(usage ? { usage } : {}),
      });
    };
    let iterator: AsyncIterator<ModelEvent> | undefined;
    try {
      iterator = this.#open(request, mode, controller.signal);
      for (;;) {
        const result = await this.#next(iterator, mode, watch, signal);
        if (result.done) {
          throw failure(
            { provider: this.client.id, secrets: [] },
            "unavailable",
            "truncated-stream",
            "the stream ended before the response was complete",
          );
        }
        active();
        // The permit is not held while the caller looks at the answer.
        if (result.value.type === "done") {
          close("ok", undefined, result.value.response.usage);
        }
        yield result.value;
      }
    } catch (caught) {
      const error = signal.aborted
        ? abortError(signal)
        : toGauntletError(caught);
      close("error", error);
      throw error;
    } finally {
      close("abandoned");
      // Not awaited. A client that ignores its signal would hold the call.
      iterator?.return?.().then(undefined, () => {});
    }
  }

  #open(
    request: ModelRequest,
    mode: Mode,
    signal: AbortSignal,
  ): AsyncIterator<ModelEvent> {
    const { client } = this;
    if (mode === "stream") {
      return client.stream(request, signal)[Symbol.asyncIterator]();
    }
    return (async function* (): AsyncGenerator<ModelEvent, void, void> {
      yield { type: "done", response: await client.generate(request, signal) };
    })();
  }

  async #next(
    iterator: AsyncIterator<ModelEvent>,
    mode: Mode,
    watch: Watch,
    signal: AbortSignal,
  ): Promise<IteratorResult<ModelEvent>> {
    const { clock, firstByteMs, idleMs } = this.#settings;
    const pending = iterator.next();
    pending.catch(() => {});
    // An API that answers in one piece is silent until it is done.
    if (mode === "generate") return abortable(pending, signal);
    // Time the caller spent between two events is not the provider's.
    const asked = clock.monotonic();
    for (;;) {
      const waiting = watch.first === undefined;
      const limit = waiting ? firstByteMs : idleMs;
      const since = waiting ? watch.started : Math.max(watch.last, asked);
      const left = since + limit - clock.monotonic();
      if (left <= 0) {
        throw failure(
          { provider: this.client.id, secrets: [] },
          "timeout",
          waiting ? "first-byte-timeout" : "idle-timeout",
          waiting
            ? `no answer within ${limit}ms`
            : `the stream was silent for ${limit}ms`,
        );
      }
      // A first byte that is no event, a ping, does not end this wait, and
      // from then on idleMs counts. Looking again within idleMs is soon
      // enough to see it.
      const wait = Math.ceil(Math.min(left, idleMs));
      const result = await within(clock, wait, pending, signal);
      if (result) return result.value;
    }
  }

  async #enter(request: ModelRequest, signal: AbortSignal): Promise<Pass> {
    const name = { provider: this.client.id, secrets: [] };
    const checkBreaker = (): void => {
      const wait = this.#breaker.refusal();
      if (wait === undefined) return;
      throw failure(
        name,
        "unavailable",
        "circuit-open",
        "not called, the last calls failed",
        wait > 0 ? { details: { retryAfterMs: wait } } : {},
      );
    };
    checkBreaker();
    const waits = this.#permits.available === 0;
    if (waits && this.#queued >= this.#settings.maxQueued) {
      throw failure(
        name,
        "unavailable",
        "queue-full",
        `${this.#queued} calls are waiting already`,
      );
    }
    if (waits) this.#queued += 1;
    let release: () => void;
    try {
      // Not raced against the signal. A permit that is handed over in the
      // moment of the abort would be lost.
      release = await this.#permits.acquire(signal);
    } finally {
      if (waits) this.#queued -= 1;
    }
    const estimate = estimateTokens(request);
    let requests = 0;
    let reserved = 0;
    try {
      requests = (await this.#requests?.take(1, signal)) ?? 0;
      reserved =
        (await this.#tokens?.take(
          estimate + request.maxOutputTokens,
          signal,
        )) ?? 0;
      // The wait can have been long.
      if (signal.aborted) throw abortError(signal);
      checkBreaker();
    } catch (error) {
      this.#requests?.credit(requests);
      this.#tokens?.credit(reserved);
      release();
      throw error;
    }
    const settle = this.#breaker.enter();
    return {
      leave: (verdict, usage) => {
        release();
        settle(verdict);
        // A failed call may have been counted by the provider, for its prompt
        // at least.
        const used = usage
          ? usage.inputTokens + usage.outputTokens
          : Math.min(estimate, reserved);
        this.#tokens?.credit(reserved - used);
      },
    };
  }
}

type Watch = {
  readonly started: number;
  first: number | undefined;
  last: number;
};

type Pass = {
  leave(verdict: Verdict, usage: Usage | undefined): void;
};

// A request the provider turned down was still answered. A rate limit is an
// answer too, and opening the breaker on it would turn a short wait into a
// long one.
function verdictOn(error: GauntletError | undefined): Verdict {
  if (!error || error.code === "cancelled" || error.code === "internal") {
    return "unknown";
  }
  if (error.details.kind === "rate-limit") return "unknown";
  return error.code === "unavailable" || error.code === "timeout"
    ? "failing"
    : "healthy";
}

const BYTES_PER_TOKEN = 3;

// Only for the limit on tokens per minute, which has to be charged before
// the count is known. It is on the high side for English, and corrected by
// the usage of the response.
export function estimateTokens(request: ModelRequest): number {
  let bytes = Buffer.byteLength(JSON.stringify(request.tools));
  for (const message of request.messages) {
    for (const part of message.content) {
      bytes += Buffer.byteLength(
        part.type === "tool-call" ? part.name + part.rawArguments : part.text,
      );
    }
  }
  return Math.ceil(bytes / BYTES_PER_TOKEN);
}
