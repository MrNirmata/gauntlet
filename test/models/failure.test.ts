import { describe, expect, it } from "vitest";
import {
  createLogger,
  GauntletError,
  Prng,
  systemClock,
  VirtualClock,
} from "../../src/base/index.ts";
import { parseHttpDate, scrub } from "../../src/models/failure.ts";
import {
  type Fetch,
  type ModelMetric,
  RecordingModel,
  resilientClient,
} from "../../src/models/index.ts";
import {
  anthropic,
  chat,
  FORMATS,
  type Format,
  KEY,
  REQUEST,
  responses,
  SSE_ANSWER,
} from "./wire-server.ts";

const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);

async function errorOf(
  format: Format,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<GauntletError> {
  const answer: Fetch = async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers,
    });
  const client = format.client("http://127.0.0.1", {
    fetch: answer,
    clock: new VirtualClock(NOW),
  });
  const caught = await client.generate(REQUEST).then(
    () => undefined,
    (error: unknown) => error,
  );
  if (!(caught instanceof GauntletError)) throw new Error("no error");
  return caught;
}

describe("status codes", () => {
  it.each([
    [400, "invalid-argument", "bad-request", false],
    [401, "denied", "auth", false],
    [402, "limit-exceeded", "quota", false],
    [403, "denied", "auth", false],
    [404, "not-found", "not-found", false],
    [408, "timeout", "server-timeout", true],
    [409, "conflict", "conflict", true],
    [413, "limit-exceeded", "request-too-large", false],
    [422, "invalid-argument", "bad-request", false],
    [429, "unavailable", "rate-limit", true],
    [500, "unavailable", "server", true],
    [503, "unavailable", "overloaded", true],
    [504, "timeout", "server-timeout", true],
    [529, "unavailable", "overloaded", true],
  ])("maps %i to %s (%s)", async (status, code, kind, retryable) => {
    const error = await errorOf(chat, status, "no JSON here");
    expect(error).toMatchObject({ code, retryable });
    expect(error.details).toMatchObject({ kind, status });
    expect(error.message).toContain("no JSON here");
  });

  it("tells a spent budget from a rate limit", async () => {
    const bodies = [
      { error: { type: "insufficient_quota", message: "x" } },
      { error: { code: "project_spend_limit_exceeded", message: "x" } },
      {
        type: "error",
        error: {
          type: "rate_limit_error",
          message: "x",
          details: { error_code: "enforced_spend_limit_reached" },
        },
      },
    ];
    for (const body of bodies) {
      const error = await errorOf(anthropic, 429, body);
      expect(error.retryable).toBe(false);
      expect(error.details.kind).toBe("quota");
    }
  });

  it("tells a prompt that is too long from another bad request", async () => {
    const bodies = [
      {
        type: "error",
        error: { type: "invalid_request_error", message: "prompt is too long" },
      },
      { error: { code: "context_length_exceeded", message: "x" } },
      {
        object: "error",
        message: "This model's maximum context length is 4096 tokens.",
        type: "BadRequestError",
        code: 400,
      },
    ];
    for (const body of bodies) {
      const error = await errorOf(chat, 400, body);
      expect(error.code).toBe("limit-exceeded");
      expect(error.details.kind).toBe("context-length");
    }
    const other = await errorOf(chat, 400, { error: { message: "bad tool" } });
    expect(other.details.kind).toBe("bad-request");
  });

  it("follows x-should-retry over the status", async () => {
    const no = await errorOf(chat, 500, "", { "x-should-retry": "false" });
    expect(no.retryable).toBe(false);
    const yes = await errorOf(chat, 400, "", { "x-should-retry": "true" });
    expect(yes.retryable).toBe(true);
  });

  it("reads an error type that is the name of an object property", async () => {
    for (const type of ["constructor", "__proto__", "toString"]) {
      const client = anthropic.client("http://127.0.0.1", {
        fetch: async () => Response.json({ type: "error", error: { type } }),
      });
      await expect(client.generate(REQUEST)).rejects.toThrowError(
        expect.objectContaining({ code: "unavailable" }),
      );
    }
  });
});

describe("retry-after", () => {
  const wait = async (headers: Record<string, string>) =>
    (await errorOf(chat, 429, "", headers)).details.retryAfterMs;

  it("reads seconds, milliseconds and a date", async () => {
    expect(await wait({ "retry-after": "7" })).toBe(7000);
    expect(await wait({ "retry-after": "0.25" })).toBe(250);
    expect(await wait({ "retry-after": "9", "retry-after-ms": "120" })).toBe(
      120,
    );
    const later = new Date(NOW + 30_000).toUTCString();
    expect(await wait({ "retry-after": later })).toBe(30_000);
    const past = new Date(NOW - 30_000).toUTCString();
    expect(await wait({ "retry-after": past })).toBe(0);
  });

  it("ignores what is neither", async () => {
    for (const text of ["-5", "soon", "1e9", "2026-01-02", ""]) {
      expect(await wait({ "retry-after": text }), text).toBeUndefined();
    }
  });

  it("reads the three date forms of RFC 9110 as one moment", () => {
    const moment = Date.UTC(1994, 10, 6, 8, 49, 37);
    const now = Date.UTC(1995, 0, 1);
    expect(parseHttpDate("Sun, 06 Nov 1994 08:49:37 GMT", now)).toBe(moment);
    expect(parseHttpDate("Sunday, 06-Nov-94 08:49:37 GMT", now)).toBe(moment);
    expect(parseHttpDate("Sun Nov  6 08:49:37 1994", now)).toBe(moment);
    // From 2026, 94 is more than 50 years ahead, so it is in the past.
    expect(parseHttpDate("Sunday, 06-Nov-94 08:49:37 GMT", NOW)).toBe(moment);
  });
});

describe("the API key", () => {
  // Everything a caller, a logger, or a journal could write down.
  const shown = (error: unknown): string => {
    const lines: string[] = [];
    const log = createLogger({
      level: "debug",
      clock: systemClock,
      write: (line: string) => {
        lines.push(line);
      },
    });
    log.error("failed", { error });
    for (let at = error; at instanceof Error; at = at.cause) {
      lines.push(at.message, String(at.stack));
      if (at instanceof GauntletError) lines.push(JSON.stringify(at.details));
    }
    return lines.join("\n");
  };

  const echo = `you sent ${KEY} and ${"x".repeat(480)}${KEY}`;
  const answers: Record<string, Fetch> = {
    "an error body": async () =>
      Response.json(
        { error: { type: KEY, code: KEY, message: echo } },
        { status: 401, headers: { "x-request-id": KEY } },
      ),
    "an error page": async () => new Response(echo, { status: 500 }),
    "a body that is not the format": async () => new Response(echo),
    "an error in the stream": async () =>
      new Response(
        `data: ${JSON.stringify({ type: "error", error: { message: echo } })}\n\n`,
        { headers: SSE_ANSWER },
      ),
    "a page in place of a stream": async () =>
      new Response(echo, { headers: { "content-type": "text/html" } }),
    "an error of fetch and its cause": async () => {
      throw new TypeError(`bad header Bearer ${KEY}`, {
        cause: new Error(`socket of ${KEY}`),
      });
    },
  };

  it.each(Object.keys(answers))(
    "stays out of what %s leads to",
    async (name) => {
      const answer = answers[name];
      if (!answer) throw new Error(name);
      for (const format of FORMATS) {
        const metrics: ModelMetric[] = [];
        const client = resilientClient(
          format.client("http://127.0.0.1", { fetch: answer }),
          {
            clock: systemClock,
            prng: new Prng(1),
            retry: { attempts: 1, baseMs: 0, maxMs: 1, jitter: 0 },
            onMetric: (metric) => metrics.push(metric),
          },
        );
        const recorder = new RecordingModel(client, {
          dir: "/nonexistent",
          secrets: [KEY],
        });
        for (const run of [
          () => recorder.generate(REQUEST),
          async () => {
            for await (const _ of recorder.stream(REQUEST));
          },
        ]) {
          const error = await run().then(
            () => undefined,
            (caught: unknown) => caught,
          );
          expect(error).toBeInstanceOf(GauntletError);
          const text = shown(error) + JSON.stringify(metrics);
          expect(text).not.toContain(KEY);
          // Nor its first half, which a cut in the wrong place leaves.
          expect(text).not.toContain(KEY.slice(0, 14));
        }
      }
    },
  );

  it("is refused with a message that does not hold it", () => {
    for (const apiKey of [`${KEY}\n`, `${KEY}é`, ""]) {
      let message = "";
      try {
        responses.client("http://127.0.0.1", { apiKey });
      } catch (error) {
        message = String(error);
      }
      expect(message).toMatch(/API key/);
      expect(message).not.toContain(KEY);
    }
  });
});

describe("scrub", () => {
  it("cuts long text after it has replaced the secrets", () => {
    const text = scrub(`${"a".repeat(495)}secret-value-1`, ["secret-value-1"]);
    expect(text).toBe(`${"a".repeat(495)}[reda... (505 characters)`);
  });

  it("finds a secret that is written with JSON escapes", () => {
    const secret = 'line "one"\nline two';
    expect(scrub(JSON.stringify({ secret }), [secret])).toBe(
      '{"secret":"[redacted]"}',
    );
  });
});
