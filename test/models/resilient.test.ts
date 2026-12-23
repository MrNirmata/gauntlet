import { getEventListeners } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import {
  type Clock,
  GauntletError,
  Prng,
  systemClock,
  VirtualClock,
} from "../../src/base/index.ts";
import {
  collect,
  estimateTokens,
  type ModelClient,
  type ModelEvent,
  type ModelMetric,
  type ModelRequest,
  type ModelResponse,
  type ResilientOptions,
  resilientClient,
  ScriptedModel,
} from "../../src/models/index.ts";
import { Breaker, TokenBucket } from "../../src/models/limits.ts";
import {
  anthropic,
  JSON_ANSWER,
  REQUEST,
  SSE_ANSWER,
  serve,
  type WireServer,
} from "./wire-server.ts";

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

const usage = (inputTokens: number, outputTokens: number) => ({
  inputTokens,
  outputTokens,
  cachedInputTokens: 0,
});
const OK: ModelResponse = {
  content: [{ type: "text", text: "ok" }],
  stop: "end",
  usage: usage(1, 1),
  model: "m",
};
const down = (details: Record<string, unknown> = {}) =>
  new GauntletError("unavailable", "down", { details });

type Step = (
  signal: AbortSignal | undefined,
  request: ModelRequest,
) => AsyncIterable<ModelEvent>;

const fails =
  (error: GauntletError): Step =>
  () => ({
    [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(error) }),
  });
const answers = (response: ModelResponse = OK): Step =>
  async function* () {
    yield { type: "text", text: "ok" };
    yield { type: "done", response };
  };
// Never settles, and does not look at its signal.
const hangs = (after: readonly ModelEvent[] = []): Step =>
  async function* () {
    yield* after;
    await new Promise(() => {});
  };

function client(
  step: (call: number) => Step,
  id = "a/m",
): ModelClient & { calls: number } {
  const self = {
    id,
    calls: 0,
    stream(request: ModelRequest, signal?: AbortSignal) {
      self.calls += 1;
      return step(self.calls)(signal, request);
    },
    generate: (request: ModelRequest, signal?: AbortSignal) =>
      collect(self, request, signal),
    cost: () => (id === "a/m" ? 1 : 2),
  };
  return self;
}

function setup(inner: ModelClient, more: Partial<ResilientOptions> = {}) {
  const clock = new VirtualClock(1_000_000);
  const metrics: ModelMetric[] = [];
  const model = resilientClient(inner, {
    clock,
    prng: new Prng(1),
    retry: { attempts: 3, baseMs: 100, maxMs: 1000, jitter: 0 },
    onMetric: (metric) => metrics.push(metric),
    ...more,
  });
  const only = <T extends ModelMetric["type"]>(type: T) =>
    metrics.filter(
      (metric): metric is Extract<ModelMetric, { type: T }> =>
        metric.type === type,
    );
  return { clock, metrics, model, only };
}

// Records how a call went without leaving a rejection unhandled.
function track<T>(promise: Promise<T>) {
  const state: { value?: T; error?: GauntletError; settled: boolean } = {
    settled: false,
  };
  promise.then(
    (value) => {
      state.value = value;
      state.settled = true;
    },
    (error: GauntletError) => {
      state.error = error;
      state.settled = true;
    },
  );
  return state;
}

describe("retries", () => {
  it("waits longer each time and gives up after the last attempt", async () => {
    const inner = client(() => fails(down()));
    const { clock, model, only } = setup(inner);
    const call = track(model.generate(REQUEST));
    await clock.advance(99);
    expect(inner.calls).toBe(1);
    await clock.advance(1);
    expect(inner.calls).toBe(2);
    await clock.advance(199);
    expect(inner.calls).toBe(2);
    await clock.advance(1);
    expect(inner.calls).toBe(3);
    expect(call.error?.message).toBe("down");
    expect(only("retry").map((metric) => metric.waitMs)).toEqual([100, 200]);
    expect(clock.pending).toBe(0);
  });

  it("does not repeat a request that is wrong", async () => {
    const inner = client(() =>
      fails(new GauntletError("invalid-argument", "bad")),
    );
    const { model } = setup(inner);
    await expect(model.generate(REQUEST)).rejects.toThrowError("bad");
    expect(inner.calls).toBe(1);
  });

  it("is never earlier than the provider asks", async () => {
    const inner = client((call) =>
      call === 1 ? fails(down({ retryAfterMs: 5000 })) : answers(),
    );
    const { clock, model } = setup(inner);
    const call = track(model.generate(REQUEST));
    await clock.advance(4999);
    expect(inner.calls).toBe(1);
    await clock.advance(101);
    expect(call.value).toEqual(OK);
  });

  it("does not wait for a provider that asks for too long", async () => {
    const inner = client(() => fails(down({ retryAfterMs: 60_001 })));
    const { model } = setup(inner);
    await expect(model.generate(REQUEST)).rejects.toThrowError("down");
    expect(inner.calls).toBe(1);
  });

  it("does not start again once output was delivered", async () => {
    const inner = client(
      () =>
        async function* () {
          yield { type: "text", text: "par" };
          throw down();
        },
    );
    const other = client(() => answers(), "b/m");
    const { model } = setup(inner, { fallbacks: [other] });
    const seen: ModelEvent[] = [];
    await expect(
      (async () => {
        for await (const event of model.stream(REQUEST)) seen.push(event);
      })(),
    ).rejects.toThrowError(
      expect.objectContaining({
        details: expect.objectContaining({ outputDelivered: true }),
      }),
    );
    expect(seen).toHaveLength(1);
    expect([inner.calls, other.calls]).toEqual([1, 0]);
  });

  it("treats a stream that ends in silence as a failure", async () => {
    const inner = client((call) =>
      call === 1 ? async function* () {} : answers(),
    );
    const { clock, model, only } = setup(inner);
    const call = track(collect(model, REQUEST));
    await clock.advance(100);
    expect(call.value).toEqual(OK);
    expect(only("attempt").map((metric) => metric.outcome)).toEqual([
      "error",
      "ok",
    ]);
  });
});

describe("timeouts", () => {
  it("ends an attempt that gives no first byte and tries again", async () => {
    const inner = client((call) => (call === 1 ? hangs() : answers()));
    const { clock, model, only } = setup(inner, { firstByteMs: 2000 });
    const call = track(collect(model, REQUEST));
    await clock.advance(2099);
    expect(inner.calls).toBe(1);
    await clock.advance(1);
    expect(call.value).toEqual(OK);
    expect(only("attempt")[0]).toMatchObject({
      kind: "first-byte-timeout",
      durationMs: 2000,
      firstByteMs: undefined,
    });
  });

  it("ends a stream that goes silent in the middle", async () => {
    const inner = client(() => hangs([{ type: "text", text: "a" }]));
    const { clock, model } = setup(inner, { firstByteMs: 10, idleMs: 3000 });
    const call = track(collect(model, REQUEST));
    await clock.advance(2999);
    expect(call.settled).toBe(false);
    await clock.advance(1);
    expect(call.error).toMatchObject({
      code: "timeout",
      details: { kind: "idle-timeout", outputDelivered: true },
    });
    expect(clock.pending).toBe(0);
  });

  it("does not count the time a slow caller takes", async () => {
    const inner = client(() => answers());
    const { clock, model } = setup(inner, { idleMs: 1000 });
    const iterator = model.stream(REQUEST)[Symbol.asyncIterator]();
    await iterator.next();
    await clock.advance(50_000);
    expect((await iterator.next()).value).toMatchObject({ type: "done" });
  });

  it("ends the call at the total, whatever it is waiting for", async () => {
    const waits: Record<string, () => ModelClient> = {
      "a hanging attempt": () => client(() => hangs()),
      "a retry": () => client(() => fails(down({ retryAfterMs: 50_000 }))),
    };
    for (const [name, inner] of Object.entries(waits)) {
      const { clock, model } = setup(inner(), { totalMs: 5000 });
      const call = track(model.generate(REQUEST));
      await clock.advance(4999);
      expect(call.settled, name).toBe(false);
      await clock.advance(1);
      expect(call.error, name).toMatchObject({
        code: "timeout",
        details: { kind: "total-timeout" },
      });
      expect(clock.pending, name).toBe(0);
    }
  });

  it("leaves no listener on the signal of the caller", async () => {
    const controller = new AbortController();
    const { model } = setup(client(() => answers()));
    for (let n = 0; n < 5; n += 1) {
      await collect(model, REQUEST, controller.signal);
    }
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  it("stops at once when the caller cancels, and does not retry", async () => {
    const controller = new AbortController();
    const inner = client(() => hangs());
    const { clock, model, only } = setup(inner);
    const call = track(model.generate(REQUEST, controller.signal));
    await turn();
    controller.abort();
    await turn();
    expect(call.error?.code).toBe("cancelled");
    expect(inner.calls).toBe(1);
    expect(only("retry")).toHaveLength(0);
    expect(clock.pending).toBe(0);
  });
});

describe("limits", () => {
  it("runs no more calls at once than allowed and refuses a full queue", async () => {
    let running = 0;
    let most = 0;
    const gate: (() => void)[] = [];
    const inner = client(
      () =>
        async function* () {
          running += 1;
          most = Math.max(most, running);
          await new Promise<void>((resolve) => gate.push(resolve));
          running -= 1;
          yield { type: "done", response: OK };
        },
    );
    const { model } = setup(inner, {
      maxConcurrent: 2,
      maxQueued: 3,
      retry: { attempts: 1, baseMs: 0, maxMs: 1, jitter: 0 },
    });
    const calls = Array.from({ length: 6 }, () =>
      track(model.generate(REQUEST)),
    );
    await turn();
    expect(calls.map((call) => call.error?.details.kind)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "queue-full",
    ]);
    while (gate.length > 0) {
      gate.shift()?.();
      await turn();
    }
    expect(most).toBe(2);
    expect(calls.filter((call) => call.value)).toHaveLength(5);
  });

  it("gives the permit back when a waiting caller cancels", async () => {
    const inner = client((call) => (call === 1 ? hangs() : answers()));
    const { model } = setup(inner, { maxConcurrent: 1 });
    const first = new AbortController();
    const second = new AbortController();
    const calls = [first, second].map((item) =>
      track(model.generate(REQUEST, item.signal)),
    );
    await turn();
    second.abort();
    first.abort();
    await turn();
    expect(calls.map((call) => call.error?.code)).toEqual([
      "cancelled",
      "cancelled",
    ]);
    expect(await model.generate(REQUEST)).toEqual(OK);
  });

  it("keeps to the requests per minute after the first burst", async () => {
    const inner = client(() => answers());
    const { clock, model } = setup(inner, { requestsPerMinute: 6 });
    const calls = Array.from({ length: 9 }, () => model.generate(REQUEST));
    await clock.advance(0);
    expect(inner.calls).toBe(6);
    await clock.advance(9999);
    expect(inner.calls).toBe(6);
    await clock.advance(1);
    expect(inner.calls).toBe(7);
    await clock.advance(20_000);
    await Promise.all(calls);
  });

  it("charges tokens before the call and corrects them after it", async () => {
    const estimate = estimateTokens(REQUEST) + REQUEST.maxOutputTokens;
    // Room for one estimate at a time, and a call that uses a tenth of it.
    const inner = client(() =>
      answers({ ...OK, usage: usage(estimate / 10, 0) }),
    );
    const { clock, model } = setup(inner, { tokensPerMinute: estimate });
    await model.generate(REQUEST);
    const second = track(model.generate(REQUEST));
    // A tenth is gone, and a tenth of a minute brings it back.
    await clock.advance(5900);
    expect(second.settled).toBe(false);
    expect(inner.calls).toBe(1);
    await clock.advance(200);
    expect(second.value).toBeDefined();
  });

  it("never lets a bucket run over its rate in any window", async () => {
    for (let seed = 0; seed < 50; seed += 1) {
      const prng = new Prng(seed);
      const clock = new VirtualClock();
      const perMinute = 1 + prng.int(100);
      const bucket = new TokenBucket(perMinute, clock);
      const taken: { at: number; amount: number }[] = [];
      const { signal } = new AbortController();
      const work = Array.from({ length: 30 }, async () => {
        const amount = 1 + prng.int(perMinute);
        await clock.sleep(prng.int(120_000));
        await bucket.take(amount, signal);
        taken.push({ at: clock.monotonic(), amount });
      });
      await clock.advance(120_000 + 31 * 60_000);
      await Promise.all(work);
      for (const [index, start] of taken.entries()) {
        let sum = 0;
        for (const item of taken.slice(index)) {
          sum += item.amount;
          const allowed = perMinute * (1 + (item.at - start.at) / 60_000);
          expect(sum, `seed ${seed}`).toBeLessThanOrEqual(allowed + 1e-3);
        }
      }
    }
  });

  it("wakes a waiting request when an estimate is given back", async () => {
    const clock = new VirtualClock();
    const bucket = new TokenBucket(100, clock);
    const { signal } = new AbortController();
    await bucket.take(100, signal);
    const waiting = track(bucket.take(80, signal));
    await turn();
    bucket.credit(79);
    await turn();
    expect(waiting.settled).toBe(false);
    bucket.credit(1);
    await turn();
    expect(waiting.value).toBe(80);
  });
});

describe("circuit breaker", () => {
  const breaker = { failures: 2, openMs: 10_000, probes: 1 };
  const once = { attempts: 1, baseMs: 0, maxMs: 1, jitter: 0 };

  it("opens, lets one probe through, and closes on its success", async () => {
    let healthy = false;
    const inner = client(() => (healthy ? answers() : fails(down())));
    const { clock, model, only } = setup(inner, { breaker, retry: once });
    const outcome = () =>
      model.generate(REQUEST).then(
        () => "ok",
        (error: GauntletError) => error.details.kind ?? "down",
      );
    expect([await outcome(), await outcome(), await outcome()]).toEqual([
      "down",
      "down",
      "circuit-open",
    ]);
    expect(inner.calls).toBe(2);
    await clock.advance(10_000);
    // Two at once: one is the probe.
    expect(await Promise.all([outcome(), outcome()])).toEqual([
      "down",
      "circuit-open",
    ]);
    expect(inner.calls).toBe(3);
    await clock.advance(10_000);
    healthy = true;
    expect(await outcome()).toBe("ok");
    expect(await outcome()).toBe("ok");
    expect(only("breaker").map((metric) => metric.state)).toEqual([
      "open",
      "half-open",
      "open",
      "half-open",
      "closed",
    ]);
  });

  it("does not open on requests that are wrong or on rate limits", async () => {
    for (const error of [
      new GauntletError("invalid-argument", "bad"),
      down({ kind: "rate-limit" }),
    ]) {
      const inner = client(() => fails(error));
      const { model } = setup(inner, { breaker, retry: once });
      for (let n = 0; n < 5; n += 1) {
        await model.generate(REQUEST).catch(() => {});
      }
      expect(inner.calls).toBe(5);
    }
  });

  it("gives the place of a cancelled probe to the next call", async () => {
    const clock = new VirtualClock();
    const states: string[] = [];
    const item = new Breaker(breaker, clock, (state) => states.push(state));
    for (let n = 0; n < 2; n += 1) item.enter()("failing");
    expect(item.refusal()).toBe(10_000);
    await clock.advance(10_000);
    expect(item.refusal()).toBeUndefined();
    const probe = item.enter();
    expect(item.refusal()).toBe(0);
    probe("unknown");
    expect(item.refusal()).toBeUndefined();
  });

  it("ignores a call from before it opened", async () => {
    const clock = new VirtualClock();
    const states: string[] = [];
    const item = new Breaker(breaker, clock, (state) => states.push(state));
    const old = item.enter();
    for (let n = 0; n < 2; n += 1) item.enter()("failing");
    await clock.advance(10_000);
    item.refusal();
    old("healthy");
    expect(states).toEqual(["open", "half-open"]);
  });
});

describe("fallbacks", () => {
  it("asks the next client, and prices the answer as its own", async () => {
    const first = client(() => fails(down()));
    const second = client(() => answers(), "b/m");
    const { clock, model, only } = setup(first, { fallbacks: [second] });
    const call = track(model.generate(REQUEST));
    await clock.advance(300);
    expect(call.value).toEqual(OK);
    expect(first.calls).toBe(3);
    expect(only("fallback")).toEqual([
      { type: "fallback", from: "a/m", to: "b/m" },
    ]);
    expect(call.value && model.cost(call.value.usage)).toBe(2);
    // Nobody can say which client a sum of usages is for.
    expect(model.cost(usage(1, 1))).toBeUndefined();
  });

  it("goes past a spent account but not past a refused key", async () => {
    const errors = {
      quota: new GauntletError("limit-exceeded", "spent", {
        details: { kind: "quota" },
      }),
      auth: new GauntletError("denied", "no", { details: { kind: "auth" } }),
    };
    const second = client(() => answers(), "b/m");
    const run = (error: GauntletError) =>
      setup(
        client(() => fails(error)),
        { fallbacks: [second] },
      ).model.generate(REQUEST);
    expect(await run(errors.quota)).toEqual(OK);
    await expect(run(errors.auth)).rejects.toThrowError("no");
    expect(second.calls).toBe(1);
  });
});

it("keeps a call alive when a metrics hook throws", async () => {
  const { model } = setup(
    client(() => answers()),
    {
      onMetric: () => {
        throw new Error("counter is broken");
      },
    },
  );
  expect(await model.generate(REQUEST)).toEqual(OK);
});

it("refuses settings that switch a limit off by accident", () => {
  const inner = new ScriptedModel([]);
  for (const more of [
    { totalMs: Number.NaN },
    { maxConcurrent: 0 },
    { idleMs: -1 },
    { requestsPerMinute: 0 },
    { tokensPerMinute: Number.POSITIVE_INFINITY },
  ]) {
    expect(() => setup(inner, more), JSON.stringify(more)).toThrowError(
      expect.objectContaining({ code: "invalid-config" }),
    );
  }
});

describe("over a socket", () => {
  let server: WireServer | undefined;
  afterEach(() => server?.close());
  const reply = { text: "ok", calls: [], input: 3, cached: 0, output: 2 };

  it("waits out a 429 with retry-after and then succeeds", async () => {
    server = await serve((_, call) =>
      call === 1
        ? { status: 429, headers: { "retry-after": "20" }, chunks: ["{}"] }
        : { headers: JSON_ANSWER, chunks: [anthropic.body(reply)] },
    );
    const waits: number[] = [];
    // Real sockets need real turns, so only the sleeps are cut short.
    const clock: Clock = {
      ...systemClock,
      sleep: (ms, signal) => {
        if (ms < 20_000 || ms > 20_100) return systemClock.sleep(ms, signal);
        waits.push(ms);
        return Promise.resolve();
      },
    };
    const model = resilientClient(anthropic.client(server.url), {
      clock,
      prng: new Prng(1),
      retry: { attempts: 2, baseMs: 100, maxMs: 1000, jitter: 1 },
    });
    expect((await model.generate(REQUEST)).usage).toEqual(usage(3, 2));
    expect(waits).toHaveLength(1);
    expect(server.seen).toHaveLength(2);
  });

  it("counts a ping as a sign of life, though it is no event", async () => {
    const clock = new VirtualClock();
    let feed: ReadableStreamDefaultController<Uint8Array> | undefined;
    const inner = anthropic.client("http://127.0.0.1", {
      fetch: async () =>
        new Response(
          new ReadableStream({
            start: (controller) => {
              feed = controller;
            },
          }),
          { headers: SSE_ANSWER },
        ),
    });
    const model = resilientClient(inner, {
      clock,
      prng: new Prng(1),
      idleMs: 1000,
      retry: { attempts: 1, baseMs: 0, maxMs: 1, jitter: 0 },
    });
    const call = track(collect(model, REQUEST));
    const ping = Buffer.from('event: ping\ndata: {"type":"ping"}\n\n');
    for (let n = 0; n < 10; n += 1) {
      await clock.advance(900);
      feed?.enqueue(ping);
      await turn();
    }
    await clock.advance(999);
    expect(call.settled).toBe(false);
    await clock.advance(1);
    expect(call.error?.details.kind).toBe("idle-timeout");
  });
});
