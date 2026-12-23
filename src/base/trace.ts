import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import type { Clock } from "./clock.ts";
import { GauntletError, messageOf } from "./errors.ts";
import type { Prng } from "./prng.ts";
import { isSecret, scrubSecrets } from "./secrets.ts";

export type SpanContext = {
  // 32 and 16 lower case hex digits, not all zero.
  readonly traceId: string;
  readonly spanId: string;
  readonly sampled: boolean;
};

export type AttributeValue =
  | string
  | number
  | boolean
  | readonly string[]
  | readonly number[]
  | readonly boolean[];
export type Attributes = Readonly<Record<string, AttributeValue>>;

export type SpanKind =
  | "internal"
  | "server"
  | "client"
  | "producer"
  | "consumer";

export type SpanStatus =
  | { readonly code: "unset" | "ok" }
  | { readonly code: "error"; readonly message: string };

export type SpanEvent = {
  readonly name: string;
  readonly timeMs: number;
  readonly attributes: Attributes;
};

// A span that has ended.
export type SpanData = SpanContext & {
  readonly parentSpanId?: string;
  readonly name: string;
  readonly kind: SpanKind;
  // Milliseconds since the epoch, with a fraction.
  readonly startMs: number;
  readonly endMs: number;
  readonly attributes: Attributes;
  readonly events: readonly SpanEvent[];
  readonly status: SpanStatus;
  // What was left out to stay within the limits of one span.
  readonly droppedAttributes: number;
  readonly droppedEvents: number;
};

export type SpanExporter = {
  // Returns at once and never throws. It is called from the code that is
  // being traced.
  export(span: SpanData): void;
};

const MAX_ATTRIBUTES = 128;
const MAX_EVENTS = 128;
const MAX_ITEMS = 128;
const MAX_TEXT = 4096;

// The W3C traceparent header. Undefined for anything the specification calls
// invalid, and then the caller starts a trace of its own.
export function parseTraceparent(
  header: string | undefined,
): SpanContext | undefined {
  const match =
    /^([\da-f]{2})-([\da-f]{32})-([\da-f]{16})-([\da-f]{2})(-.*)?$/.exec(
      header ?? "",
    );
  if (!match) return undefined;
  const [, version, traceId = "", spanId = "", flags = "", more] = match;
  // A later version may add fields. Version 00 has none, and ff is reserved.
  if (version === "ff" || (version === "00" && more !== undefined)) {
    return undefined;
  }
  if (/^0+$/.test(traceId) || /^0+$/.test(spanId)) return undefined;
  return { traceId, spanId, sampled: (Number.parseInt(flags, 16) & 1) === 1 };
}

export function formatTraceparent(context: SpanContext): string {
  const flags = context.sampled ? "01" : "00";
  return `00-${context.traceId}-${context.spanId}-${flags}`;
}

export type SpanOptions = {
  readonly kind?: SpanKind;
  readonly attributes?: Attributes;
  // The caller in another process. Without it the parent is the span that is
  // active here, if there is one.
  readonly parent?: SpanContext;
};

export type TracerOptions = {
  readonly clock: Clock;
  readonly exporter: SpanExporter;
  // For ids that can be repeated. Without it they come from the system.
  readonly prng?: Prng;
};

const active = new AsyncLocalStorage<Span>();

// The span the current code runs in, also after an await.
export function activeSpan(): Span | undefined {
  return active.getStore();
}

export class Tracer {
  readonly #clock: Clock;
  readonly #exporter: SpanExporter;
  readonly #prng: Prng | undefined;

  constructor(options: TracerOptions) {
    this.#clock = options.clock;
    this.#exporter = options.exporter;
    this.#prng = options.prng;
  }

  // A span that the caller ends. It is not the active one.
  start(name: string, options: SpanOptions = {}): Span {
    const parent = options.parent ?? activeSpan()?.context;
    const context: SpanContext = {
      traceId: parent?.traceId ?? this.#id(16),
      spanId: this.#id(8),
      // Whoever started the trace decides whether it is recorded.
      sampled: parent?.sampled ?? true,
    };
    return new Span(
      name,
      context,
      parent?.spanId,
      options,
      this.#clock,
      this.#exporter,
    );
  }

  // Runs the task in a span that ends with it. An error marks the span and is
  // thrown on.
  async run<T>(
    name: string,
    options: SpanOptions,
    task: (span: Span) => Promise<T> | T,
  ): Promise<T> {
    const span = this.start(name, options);
    try {
      return await active.run(span, () => task(span));
    } catch (error) {
      span.fail(error);
      throw error;
    } finally {
      span.end();
    }
  }

  #id(bytes: number): string {
    for (;;) {
      let id = "";
      if (this.#prng) {
        for (let index = 0; index < bytes; index += 4) {
          id += this.#prng.uint32().toString(16).padStart(8, "0");
        }
      } else {
        id = randomBytes(bytes).toString("hex");
      }
      if (!/^0+$/.test(id)) return id;
    }
  }
}

export class Span {
  readonly context: SpanContext;
  readonly #name: string;
  readonly #parentSpanId: string | undefined;
  readonly #kind: SpanKind;
  readonly #clock: Clock;
  readonly #exporter: SpanExporter;
  readonly #startMs: number;
  readonly #startedAt: number;
  readonly #attributes = new Map<string, AttributeValue>();
  readonly #events: SpanEvent[] = [];
  #status: SpanStatus = { code: "unset" };
  #droppedAttributes = 0;
  #droppedEvents = 0;
  #ended = false;

  constructor(
    name: string,
    context: SpanContext,
    parentSpanId: string | undefined,
    options: SpanOptions,
    clock: Clock,
    exporter: SpanExporter,
  ) {
    this.#name = cut(name);
    this.context = context;
    this.#parentSpanId = parentSpanId;
    this.#kind = options.kind ?? "internal";
    this.#clock = clock;
    this.#exporter = exporter;
    this.#startMs = clock.now();
    this.#startedAt = clock.monotonic();
    this.set(options.attributes ?? {});
  }

  // Everything below does nothing once the span has ended.
  set(attributes: Attributes): void {
    if (!this.#recording()) return;
    for (const [key, value] of Object.entries(attributes)) {
      const name = cut(key);
      if (
        !this.#attributes.has(name) &&
        this.#attributes.size >= MAX_ATTRIBUTES
      ) {
        this.#droppedAttributes += 1;
        continue;
      }
      this.#attributes.set(name, cutValue(key, value));
    }
  }

  event(name: string, attributes: Attributes = {}): void {
    if (!this.#recording()) return;
    if (this.#events.length >= MAX_EVENTS) {
      this.#droppedEvents += 1;
      return;
    }
    const entries = Object.entries(attributes).slice(0, MAX_ATTRIBUTES);
    this.#events.push({
      name: cut(name),
      timeMs: this.#time(),
      attributes: Object.fromEntries(
        entries.map(([key, value]) => [cut(key), cutValue(key, value)]),
      ),
    });
  }

  setStatus(status: SpanStatus): void {
    if (!this.#recording()) return;
    this.#status =
      status.code === "error"
        ? { code: "error", message: cut(status.message) }
        : status;
  }

  // The names are those of the OpenTelemetry conventions for exceptions.
  fail(error: unknown): void {
    const type = error instanceof GauntletError ? error.code : nameOf(error);
    const message = messageOf(error);
    this.event("exception", {
      "exception.type": type,
      "exception.message": message,
    });
    this.setStatus({ code: "error", message });
  }

  end(): void {
    if (!this.#recording()) return;
    this.#ended = true;
    this.#exporter.export({
      ...this.context,
      ...(this.#parentSpanId === undefined
        ? {}
        : { parentSpanId: this.#parentSpanId }),
      name: this.#name,
      kind: this.#kind,
      startMs: this.#startMs,
      endMs: this.#time(),
      attributes: Object.fromEntries(this.#attributes),
      events: this.#events,
      status: this.#status,
      droppedAttributes: this.#droppedAttributes,
      droppedEvents: this.#droppedEvents,
    });
  }

  #recording(): boolean {
    return this.context.sampled && !this.#ended;
  }

  // The wall clock may be set back while the span runs. The length comes from
  // the clock that is not.
  #time(): number {
    return this.#startMs + (this.#clock.monotonic() - this.#startedAt);
  }
}

function nameOf(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

// A span leaves the machine, so it gets the treatment of a log line. The text
// is cut wide, scrubbed, and cut again: half a key at the edge of the first
// cut has no known shape, and the second cut drops it.
function cut(text: string): string {
  return scrubSecrets(text.slice(0, 4 * MAX_TEXT)).slice(0, MAX_TEXT);
}

function cutValue(key: string, value: AttributeValue): AttributeValue {
  if (isSecret(key, value)) return "[redacted]";
  if (typeof value === "string") return cut(value);
  if (typeof value !== "object") return value;
  // A copy: the caller may go on to change the list.
  return value
    .slice(0, MAX_ITEMS)
    .map((item) => (typeof item === "string" ? cut(item) : item)) as
    | string[]
    | number[]
    | boolean[];
}

// Keeps the newest spans, for a test or a page that shows them.
export class MemoryExporter implements SpanExporter {
  readonly #limit: number;
  #spans: SpanData[] = [];
  #dropped = 0;

  constructor(limit = 1000) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new GauntletError("invalid-argument", "the limit is at least 1");
    }
    this.#limit = limit;
  }

  get spans(): readonly SpanData[] {
    return this.#spans.slice(-this.#limit);
  }

  get dropped(): number {
    return this.#dropped + Math.max(0, this.#spans.length - this.#limit);
  }

  export(span: SpanData): void {
    this.#spans.push(span);
    // Cut in halves and not one at a time, which would move every span on
    // every export.
    if (this.#spans.length >= 2 * this.#limit) {
      this.#dropped += this.#spans.length - this.#limit;
      this.#spans = this.#spans.slice(-this.#limit);
    }
  }
}
