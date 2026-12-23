import { describe, expect, it } from "vitest";
import {
  activeSpan,
  type Fetch,
  formatTraceparent,
  GauntletError,
  MemoryExporter,
  OtlpExporter,
  type OtlpOptions,
  Prng,
  parseTraceparent,
  type SpanData,
  Tracer,
  VirtualClock,
} from "../../src/base/index.ts";

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const SPAN = "00f067aa0ba902b7";

describe("traceparent", () => {
  it.each([
    [`00-${TRACE}-${SPAN}-01`, true],
    [`00-${TRACE}-${SPAN}-00`, false],
    // Bits that version 00 does not define.
    [`00-${TRACE}-${SPAN}-ff`, true],
    [`00-${TRACE}-${SPAN}-02`, false],
    // A later version is read as far as it is known.
    [`cc-${TRACE}-${SPAN}-01`, true],
    [`cc-${TRACE}-${SPAN}-01-what-the-future-holds`, true],
  ])("reads %s", (header, sampled) => {
    expect(parseTraceparent(header)).toEqual({
      traceId: TRACE,
      spanId: SPAN,
      sampled,
    });
  });

  it.each([
    undefined,
    "",
    `ff-${TRACE}-${SPAN}-01`,
    `00-${TRACE}-${SPAN}-01-extra`,
    `00-${TRACE}-${SPAN}-01-`,
    `cc-${TRACE}-${SPAN}-01.what`,
    `00-${"0".repeat(32)}-${SPAN}-01`,
    `00-${TRACE}-${"0".repeat(16)}-01`,
    `00-${TRACE.toUpperCase()}-${SPAN}-01`,
    `00-${TRACE}-${SPAN}-1`,
    `0-${TRACE}-${SPAN}-01`,
    ` 00-${TRACE}-${SPAN}-01`,
    `00-${TRACE}-${SPAN}-01\n`,
    `00-${TRACE.slice(1)}-${SPAN}-01`,
  ])("refuses %j", (header) => {
    expect(parseTraceparent(header)).toBeUndefined();
  });

  it("writes only the flag it knows", () => {
    const context = parseTraceparent(`cc-${TRACE}-${SPAN}-ff-x`);
    if (!context) throw new Error("not read");
    expect(formatTraceparent(context)).toBe(`00-${TRACE}-${SPAN}-01`);
  });
});

function setup() {
  const clock = new VirtualClock(1_700_000_000_000);
  const exporter = new MemoryExporter();
  const tracer = new Tracer({ clock, exporter, prng: new Prng("trace") });
  return { clock, exporter, tracer };
}

describe("Tracer", () => {
  it("nests spans through awaits, also when tasks interleave", async () => {
    const { clock, exporter, tracer } = setup();
    const work = (name: string, ms: number) =>
      tracer.run(name, {}, async (outer) => {
        await clock.sleep(ms);
        await tracer.run(`${name}/inner`, {}, async () => {
          await clock.sleep(ms);
          expect(activeSpan()).not.toBe(outer);
        });
        expect(activeSpan()).toBe(outer);
      });
    const all = Promise.all([work("a", 3), work("b", 2), work("c", 5)]);
    await clock.advance(20);
    await all;
    expect(activeSpan()).toBeUndefined();
    const spans = new Map(exporter.spans.map((span) => [span.name, span]));
    expect(spans.size).toBe(6);
    for (const name of ["a", "b", "c"]) {
      const outer = spans.get(name);
      const inner = spans.get(`${name}/inner`);
      expect(outer?.parentSpanId).toBeUndefined();
      expect(inner?.parentSpanId).toBe(outer?.spanId);
      expect(inner?.traceId).toBe(outer?.traceId);
    }
    expect(new Set(exporter.spans.map((span) => span.traceId)).size).toBe(3);
    expect(spans.get("a")).toMatchObject({
      startMs: 1_700_000_000_000,
      endMs: 1_700_000_000_006,
    });
  });

  it("marks a span whose task throws, and throws the same error", async () => {
    const { exporter, tracer } = setup();
    const error = new GauntletError("denied", "not allowed");
    const running = tracer.run("call", { kind: "client" }, () => {
      throw error;
    });
    await expect(running).rejects.toBe(error);
    expect(exporter.spans[0]).toMatchObject({
      kind: "client",
      status: { code: "error", message: "not allowed" },
      events: [
        {
          name: "exception",
          attributes: {
            "exception.type": "denied",
            "exception.message": "not allowed",
          },
        },
      ],
    });
  });

  it("goes on with a trace from outside, recorded or not", async () => {
    const { exporter, tracer } = setup();
    const from = (flags: string) =>
      parseTraceparent(`00-${TRACE}-${SPAN}-${flags}`);
    for (const flags of ["01", "00"]) {
      const parent = from(flags);
      if (!parent) throw new Error("not read");
      await tracer.run("serve", { parent }, async (span) => {
        const header = formatTraceparent(span.context);
        expect(header).toMatch(
          new RegExp(`^00-${TRACE}-[0-9a-f]{16}-${flags}$`),
        );
        expect(header).not.toContain(SPAN);
      });
    }
    expect(exporter.spans).toHaveLength(1);
    expect(exporter.spans[0]).toMatchObject({ parentSpanId: SPAN });
  });

  it("bounds what one span holds and ignores what comes after its end", () => {
    const { exporter, tracer } = setup();
    const span = tracer.start("big");
    const list = ["x"];
    span.set({ list });
    list.push("y");
    for (let index = 0; index < 500; index += 1) {
      span.set({ [`k${index}`]: "v".repeat(10_000) });
      span.event(`e${index}`);
    }
    span.set({ list: ["z"] });
    span.end();
    span.end();
    span.set({ late: true });
    span.event("late");
    expect(exporter.spans).toHaveLength(1);
    const data = exporter.spans[0] as SpanData;
    expect(Object.keys(data.attributes)).toHaveLength(128);
    expect(data.attributes.list).toEqual(["z"]);
    expect(data.attributes.k0).toHaveLength(4096);
    expect(data.droppedAttributes).toBe(500 - 127);
    expect(data.events).toHaveLength(128);
    expect(data.droppedEvents).toBe(500 - 128);
  });

  it("lets no secret onto a span, by its name or its shape", async () => {
    const exporter = new MemoryExporter();
    const tracer = new Tracer({ clock: new VirtualClock(), exporter });
    const key = "sk-ant-abcdefghijklmnop";
    await expect(
      tracer.run(
        `call ${key}`,
        { attributes: { apiKey: "plainword", inputTokens: 12 } },
        (span) => {
          span.event("sent", {
            password: "hunter2",
            urls: ["https://me:hunter2@example.com/x"],
            // The cut falls inside the key.
            long: `${"x ".repeat(2044)}${key}`,
          });
          throw new Error(`401 for Bearer abcdefgh12345678`);
        },
      ),
    ).rejects.toThrowError(/401/);
    const text = JSON.stringify(exporter.spans);
    expect(text).not.toMatch(/sk-ant|plainword|hunter2|abcdefgh/);
    expect(exporter.spans[0]?.attributes.inputTokens).toBe(12);
  });

  it("measures by the clock that does not go back", () => {
    const exporter = new MemoryExporter();
    let wall = 5000;
    let steady = 10;
    const clock = {
      now: () => wall,
      monotonic: () => steady,
      sleep: async () => {},
    };
    const span = new Tracer({ clock, exporter }).start("s");
    wall = 1000;
    steady = 12.5;
    span.end();
    expect(exporter.spans[0]).toMatchObject({ startMs: 5000, endMs: 5002.5 });
  });

  it("keeps the newest spans in memory and counts the others", () => {
    const exporter = new MemoryExporter(3);
    const { clock } = setup();
    const tracer = new Tracer({ clock, exporter });
    for (let index = 0; index < 20; index += 1) {
      tracer.start(`s${index}`).end();
      expect(exporter.spans.length + exporter.dropped).toBe(index + 1);
    }
    expect(exporter.spans.map((span) => span.name)).toEqual([
      "s17",
      "s18",
      "s19",
    ]);
  });
});

type Reply = { status: number; retryAfter?: string } | Error | "hang";

function collector(replies: Reply[] = []) {
  const bodies: string[][] = [];
  const headers: Record<string, string>[] = [];
  let open = 0;
  let widest = 0;
  const fetch: Fetch = async (_url, init) => {
    open += 1;
    widest = Math.max(widest, open);
    headers.push(init.headers);
    const { resourceSpans } = JSON.parse(init.body);
    bodies.push(
      resourceSpans[0].scopeSpans[0].spans.map(
        (span: { name: string }) => span.name,
      ),
    );
    const reply = replies.shift() ?? { status: 200 };
    try {
      if (reply === "hang") {
        await new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () =>
            reject(init.signal.reason),
          );
        });
      }
      if (reply instanceof Error) throw reply;
      const { status, retryAfter = null } = reply as Exclude<
        Reply,
        Error | "hang"
      >;
      return { status, headers: { get: () => retryAfter }, body: null };
    } finally {
      open -= 1;
    }
  };
  return { fetch, bodies, headers, widest: () => widest };
}

function otlp(fetch: Fetch, options: Partial<OtlpOptions> = {}) {
  const clock = new VirtualClock(1_700_000_000_000);
  const exporter = new OtlpExporter({
    url: "http://collector/v1/traces",
    fetch,
    clock,
    prng: new Prng("otlp"),
    resource: { "service.name": "test" },
    ...options,
  });
  const tracer = new Tracer({ clock, exporter, prng: new Prng("ids") });
  const spans = (...names: string[]) => {
    for (const name of names) tracer.start(name).end();
  };
  return { clock, exporter, tracer, spans };
}

describe("OtlpExporter", () => {
  it("writes the JSON of the OTLP specification", async () => {
    let sent = "";
    const { clock, exporter, tracer } = otlp(async (_url, init) => {
      sent = init.body;
      return { status: 200, headers: { get: () => null }, body: null };
    });
    const parent = { traceId: TRACE, spanId: SPAN, sampled: true };
    const span = tracer.start("I'm a client span", { kind: "client", parent });
    span.set({ s: "x", i: 5, d: 0.5, b: true, l: ["a"], n: Number.NaN });
    await clock.advance(1.25);
    span.event("e", { big: 2 ** 60 });
    span.setStatus({ code: "error", message: "no" });
    span.end();
    await exporter.flush();
    const start = "1700000000000000000";
    const end = "1700000000001250000";
    expect(JSON.parse(sent)).toEqual({
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: "service.name", value: { stringValue: "test" } },
            ],
          },
          scopeSpans: [
            {
              scope: { name: "gauntlet" },
              spans: [
                {
                  traceId: TRACE,
                  spanId: span.context.spanId,
                  parentSpanId: SPAN,
                  flags: 1,
                  name: "I'm a client span",
                  kind: 3,
                  startTimeUnixNano: start,
                  endTimeUnixNano: end,
                  attributes: [
                    { key: "s", value: { stringValue: "x" } },
                    { key: "i", value: { intValue: "5" } },
                    { key: "d", value: { doubleValue: 0.5 } },
                    { key: "b", value: { boolValue: true } },
                    {
                      key: "l",
                      value: { arrayValue: { values: [{ stringValue: "a" }] } },
                    },
                    { key: "n", value: { doubleValue: "NaN" } },
                  ],
                  droppedAttributesCount: 0,
                  events: [
                    {
                      name: "e",
                      timeUnixNano: end,
                      attributes: [
                        { key: "big", value: { doubleValue: 2 ** 60 } },
                      ],
                    },
                  ],
                  droppedEventsCount: 0,
                  status: { code: 2, message: "no" },
                },
              ],
            },
          ],
        },
      ],
    });
  });

  it("sends when the batch is full or the interval is over", async () => {
    const server = collector();
    const { clock, exporter, spans } = otlp(server.fetch, { maxBatch: 3 });
    spans("a", "b");
    await clock.advance(4999);
    expect(server.bodies).toEqual([]);
    await clock.advance(1);
    expect(server.bodies).toEqual([["a", "b"]]);
    spans("c", "d", "e", "f");
    await clock.advance(0);
    expect(server.bodies.slice(1)).toEqual([["c", "d", "e"], ["f"]]);
    expect(exporter.stats).toEqual({ exported: 6, dropped: 0, queued: 0 });
    expect(clock.pending).toBe(0);
    expect(server.widest()).toBe(1);
  });

  it("drops what does not fit while the collector hangs, and counts it", async () => {
    const server = collector(["hang"]);
    const { clock, exporter, spans } = otlp(server.fetch, {
      maxBatch: 2,
      maxQueue: 3,
      timeoutMs: 100,
    });
    spans("a", "b");
    await clock.advance(1);
    spans("c", "d", "e", "f", "g");
    expect(exporter.stats).toEqual({ exported: 0, dropped: 2, queued: 3 });
    // The first request times out and its batch is sent again.
    await clock.advance(20_000);
    expect(server.bodies).toEqual([["a", "b"], ["a", "b"], ["c", "d"], ["e"]]);
    expect(exporter.stats).toEqual({ exported: 5, dropped: 2, queued: 0 });
  });

  it("repeats what may be repeated and waits as long as it is told", async () => {
    const server = collector([
      new TypeError("fetch failed"),
      { status: 429, retryAfter: "30" },
      { status: 200 },
    ]);
    const { clock, exporter, spans } = otlp(server.fetch, { maxBatch: 1 });
    spans("a");
    await clock.advance(29_000);
    expect(server.bodies).toHaveLength(2);
    await clock.advance(2000);
    expect(server.bodies).toHaveLength(3);
    expect(exporter.stats).toEqual({ exported: 1, dropped: 0, queued: 0 });
  });

  it("does not repeat a batch the collector refused, and goes on", async () => {
    const server = collector([{ status: 400 }]);
    const { clock, exporter, spans } = otlp(server.fetch, { maxBatch: 1 });
    spans("a", "b");
    await clock.advance(0);
    expect(server.bodies).toEqual([["a"], ["b"]]);
    expect(exporter.stats).toEqual({ exported: 1, dropped: 1, queued: 0 });
  });

  it("sends what is queued on shutdown and takes nothing after it", async () => {
    const server = collector();
    const { clock, exporter, spans } = otlp(server.fetch, { maxBatch: 2 });
    spans("a", "b", "c");
    await Promise.all([exporter.shutdown(), exporter.shutdown()]);
    expect(server.bodies).toEqual([["a", "b"], ["c"]]);
    spans("late");
    expect(exporter.stats).toEqual({ exported: 3, dropped: 1, queued: 0 });
    await clock.advance(10_000);
    expect(server.bodies).toHaveLength(2);
    expect(clock.pending).toBe(0);
  });

  it("gives up at the time limit of shutdown and counts every span", async () => {
    const server = collector(["hang", "hang", "hang", "hang"]);
    const { clock, exporter, spans } = otlp(server.fetch, {
      maxBatch: 2,
      timeoutMs: 100,
    });
    spans("a", "b", "c", "d", "e");
    let done = false;
    const closing = exporter.shutdown().then(() => {
      done = true;
    });
    await clock.advance(99);
    expect(done).toBe(false);
    await clock.advance(1);
    await closing;
    expect(exporter.stats).toEqual({ exported: 0, dropped: 5, queued: 0 });
    expect(clock.pending).toBe(0);
  });

  it("keeps the caller's headers out of the log", async () => {
    const lines: unknown[] = [];
    const log = (message: string, fields?: unknown) =>
      void lines.push(message, fields);
    const logger = { debug: log, info: log, warn: log, error: log };
    const server = collector([{ status: 401 }]);
    const { clock, spans } = otlp(server.fetch, {
      maxBatch: 1,
      headers: { "x-key": "hunter2" },
      logger: { ...logger, with: () => ({ ...logger, with: () => never() }) },
    });
    spans("a");
    await clock.advance(0);
    expect(server.headers[0]).toMatchObject({ "x-key": "hunter2" });
    expect(lines).toHaveLength(2);
    expect(JSON.stringify(lines)).toContain("status 401");
    expect(JSON.stringify(lines)).not.toContain("hunter2");
  });
});

function never(): never {
  throw new Error("not used");
}
