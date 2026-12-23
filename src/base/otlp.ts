import { DEFAULT_RETRY, retry, throwIfAborted, withDeadline } from "./async.ts";
import type { Clock } from "./clock.ts";
import { GauntletError, messageOf } from "./errors.ts";
import { type Logger, silentLogger } from "./log.ts";
import type { Prng } from "./prng.ts";
import type {
  Attributes,
  AttributeValue,
  SpanData,
  SpanExporter,
} from "./trace.ts";

// The part of fetch that is used. The global one fits.
export type Fetch = (
  url: string,
  init: {
    readonly method: "POST";
    readonly headers: Record<string, string>;
    readonly body: string;
    readonly signal: AbortSignal;
    readonly redirect: "error";
  },
) => Promise<{
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  readonly body: { cancel(): Promise<void> } | null;
}>;

export type OtlpOptions = {
  // The full address, such as http://localhost:4318/v1/traces.
  readonly url: string;
  readonly fetch: Fetch;
  readonly clock: Clock;
  readonly prng: Prng;
  // service.name and what else describes this process.
  readonly resource: Attributes;
  readonly headers?: Readonly<Record<string, string>>;
  readonly logger?: Logger;
  // Spans that wait. One batch more can be on its way.
  readonly maxQueue?: number;
  readonly maxBatch?: number;
  // How long a span waits for others before it is sent.
  readonly intervalMs?: number;
  // For one request, and for all of shutdown.
  readonly timeoutMs?: number;
};

export type OtlpStats = {
  readonly exported: number;
  readonly dropped: number;
  readonly queued: number;
};

// Sends spans to an OpenTelemetry collector as JSON over HTTP, one batch at a
// time. Tracing gives way to the work it traces: when the collector is slow
// the queue fills up, and new spans are dropped and counted.
export class OtlpExporter implements SpanExporter {
  readonly #options: OtlpOptions;
  readonly #logger: Logger;
  readonly #maxQueue: number;
  readonly #maxBatch: number;
  readonly #intervalMs: number;
  readonly #timeoutMs: number;
  readonly #queue: SpanData[] = [];
  readonly #stop = new AbortController();
  #timer: AbortController | undefined;
  #sending: Promise<void> | undefined;
  #closing: Promise<void> | undefined;
  #exported = 0;
  #dropped = 0;

  constructor(options: OtlpOptions) {
    this.#options = options;
    this.#logger = options.logger ?? silentLogger;
    this.#maxQueue = positive(options.maxQueue ?? 2048, "maxQueue");
    this.#maxBatch = positive(options.maxBatch ?? 512, "maxBatch");
    this.#intervalMs = positive(options.intervalMs ?? 5000, "intervalMs");
    this.#timeoutMs = positive(options.timeoutMs ?? 10_000, "timeoutMs");
  }

  get stats(): OtlpStats {
    return {
      exported: this.#exported,
      dropped: this.#dropped,
      queued: this.#queue.length,
    };
  }

  export(span: SpanData): void {
    if (this.#closing || this.#queue.length >= this.#maxQueue) {
      this.#dropped += 1;
      return;
    }
    this.#queue.push(span);
    if (this.#queue.length >= this.#maxBatch) void this.#drain();
    else this.#schedule();
  }

  // Resolves when every span that was queued has been sent or dropped.
  async flush(): Promise<void> {
    while (this.#queue.length > 0 || this.#sending) await this.#drain();
  }

  // Sends what is queued, and gives up on the rest at the time limit. Spans
  // that end later are dropped.
  shutdown(): Promise<void> {
    this.#closing ??= this.#close();
    return this.#closing;
  }

  async #close(): Promise<void> {
    const { clock } = this.#options;
    try {
      await withDeadline(clock, this.#timeoutMs, undefined, () => this.flush());
    } catch (error) {
      this.#logger.warn("spans were not sent before shutdown", {
        error: messageOf(error),
        spans: this.#queue.length,
      });
      this.#dropped += this.#queue.splice(0).length;
      this.#stop.abort();
      await this.#sending;
    } finally {
      this.#timer?.abort();
    }
  }

  // One timer at a time, set by the first span that waits.
  #schedule(): void {
    if (this.#timer || this.#sending) return;
    const timer = new AbortController();
    this.#timer = timer;
    this.#options.clock.sleep(this.#intervalMs, timer.signal).then(
      () => this.#drain(),
      () => {},
    );
  }

  // Joins the sending that is under way, or starts it.
  #drain(): Promise<void> {
    this.#timer?.abort();
    this.#timer = undefined;
    this.#sending ??= this.#sendAll().finally(() => {
      this.#sending = undefined;
      // A span can end between the last look at the queue and here.
      if (this.#queue.length > 0) this.#schedule();
    });
    return this.#sending;
  }

  async #sendAll(): Promise<void> {
    while (this.#queue.length > 0) {
      const batch = this.#queue.splice(0, this.#maxBatch);
      try {
        await this.#send(encodeSpans(batch, this.#options.resource));
        this.#exported += batch.length;
      } catch (error) {
        this.#dropped += batch.length;
        // The message of an error from fetch, and not its cause, which can
        // hold the request with its headers.
        this.#logger.warn("a batch of spans was dropped", {
          error: messageOf(error),
          spans: batch.length,
        });
      }
    }
  }

  #send(body: string): Promise<void> {
    const { clock, prng, url, headers } = this.#options;
    const signal = this.#stop.signal;
    return retry(DEFAULT_RETRY, { clock, prng, signal }, () =>
      withDeadline(clock, this.#timeoutMs, signal, async (limit) => {
        const response = await this.#options
          .fetch(url, {
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
            body,
            signal: limit,
            // A redirect would carry the headers to another host.
            redirect: "error",
          })
          .catch((error: unknown) => {
            throwIfAborted(limit);
            throw new GauntletError("unavailable", messageOf(error));
          });
        // Unread, the body would keep the connection.
        await response.body?.cancel().catch(() => {});
        if (response.status >= 200 && response.status < 300) return;
        throw refusal(response.status, response.headers.get("retry-after"));
      }),
    );
  }
}

// The specification names the four statuses after which a batch may be sent
// again.
function refusal(status: number, retryAfter: string | null): GauntletError {
  const retryable = [429, 502, 503, 504].includes(status);
  const seconds = /^\d{1,9}$/.test(retryAfter ?? "") && Number(retryAfter);
  return new GauntletError(
    "unavailable",
    `the collector answered with status ${status}`,
    {
      retryable,
      details: seconds === false ? {} : { retryAfterMs: seconds * 1000 },
    },
  );
}

function positive(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new GauntletError("invalid-argument", `${name} is at least 1`);
  }
  return value;
}

const KINDS = {
  internal: 1,
  server: 2,
  client: 3,
  producer: 4,
  consumer: 5,
} as const;
const STATUSES = { unset: 0, ok: 1, error: 2 } as const;

// The JSON form of ExportTraceServiceRequest. 64-bit integers are strings in
// it, and ids are hex, where protobuf's own JSON would have base64.
export function encodeSpans(
  spans: readonly SpanData[],
  resource: Attributes,
): string {
  return JSON.stringify({
    resourceSpans: [
      {
        resource: { attributes: encodeAttributes(resource) },
        scopeSpans: [
          {
            scope: { name: "gauntlet" },
            spans: spans.map((span) => ({
              traceId: span.traceId,
              spanId: span.spanId,
              ...(span.parentSpanId === undefined
                ? {}
                : { parentSpanId: span.parentSpanId }),
              flags: span.sampled ? 1 : 0,
              name: span.name,
              kind: KINDS[span.kind],
              startTimeUnixNano: nanoseconds(span.startMs),
              endTimeUnixNano: nanoseconds(span.endMs),
              attributes: encodeAttributes(span.attributes),
              droppedAttributesCount: span.droppedAttributes,
              events: span.events.map((event) => ({
                name: event.name,
                timeUnixNano: nanoseconds(event.timeMs),
                attributes: encodeAttributes(event.attributes),
              })),
              droppedEventsCount: span.droppedEvents,
              status: {
                ...span.status,
                code: STATUSES[span.status.code],
              },
            })),
          },
        ],
      },
    ],
  });
}

// Today in nanoseconds is past 2^53, so the whole milliseconds are multiplied
// as a bigint.
function nanoseconds(ms: number): string {
  const whole = Math.floor(ms);
  const rest = Math.round((ms - whole) * 1e6);
  return String(BigInt(whole) * 1_000_000n + BigInt(rest));
}

function encodeAttributes(attributes: Attributes): unknown[] {
  return Object.entries(attributes).map(([key, value]) => ({
    key,
    value: encodeValue(value),
  }));
}

function encodeValue(value: AttributeValue): unknown {
  if (typeof value === "string") return { stringValue: value.toWellFormed() };
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "object") {
    return { arrayValue: { values: value.map((item) => encodeValue(item)) } };
  }
  if (Number.isSafeInteger(value)) return { intValue: String(value) };
  // JSON has no NaN, and protobuf writes it as a string.
  return { doubleValue: Number.isFinite(value) ? value : String(value) };
}
