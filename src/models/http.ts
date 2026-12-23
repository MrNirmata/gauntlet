import type { Clock } from "../base/clock.ts";
import { GauntletError, isGauntletError, messageOf } from "../base/errors.ts";
import { noteActivity } from "./activity.ts";
import {
  failure,
  providerFailure,
  type Reporter,
  readProviderError,
} from "./failure.ts";
import { type SseEvent, SseParser } from "./sse.ts";

// The part of fetch that is used. The global one fits.
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export type Endpoint = Reporter & {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly fetch: Fetch;
  readonly clock: Clock;
};

// Across a whole response, streamed or not. It bounds everything a client
// holds for one call.
export const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;

export async function postJson(
  endpoint: Endpoint,
  body: string,
  signal?: AbortSignal,
): Promise<string> {
  const response = await post(endpoint, body, "application/json", signal);
  const decoder = new TextDecoder("utf-8");
  let text = "";
  for await (const chunk of chunks(endpoint, response, signal)) {
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

export async function* postStream(
  endpoint: Endpoint,
  body: string,
  signal?: AbortSignal,
): AsyncGenerator<SseEvent, void, void> {
  const response = await post(endpoint, body, "text/event-stream", signal);
  const type = response.headers.get("content-type") ?? "none";
  if (!/^text\/event-stream\s*(?:;|$)/i.test(type)) {
    const text = await head(endpoint, response, signal);
    throw failure(
      endpoint,
      "unavailable",
      "protocol",
      `answered a stream request with content type ${type}: ${text}`,
    );
  }
  const parser = new SseParser();
  for await (const chunk of chunks(endpoint, response, signal)) {
    yield* parser.push(chunk);
  }
}

async function post(
  endpoint: Endpoint,
  body: string,
  accept: string,
  signal: AbortSignal | undefined,
): Promise<Response> {
  if (signal?.aborted) throw abortError(signal);
  let response: Response;
  try {
    response = await endpoint.fetch(endpoint.url, {
      method: "POST",
      headers: {
        ...endpoint.headers,
        "content-type": "application/json",
        accept,
      },
      body,
      // A followed redirect sends the prompt, and any key in a header fetch
      // does not know to be one, to a host nobody configured.
      redirect: "manual",
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    throw interrupted(endpoint, error, signal);
  }
  noteActivity(signal);
  if (response.ok) return response;
  throw providerFailure(
    endpoint,
    readProviderError(await head(endpoint, response, signal), response.status),
    { values: response.headers, clock: endpoint.clock },
  );
}

// The first part of a body that is only going to be quoted. A body that
// breaks off does not hide the status it came with.
async function head(
  endpoint: Endpoint,
  response: Response,
  signal: AbortSignal | undefined,
): Promise<string> {
  const decoder = new TextDecoder("utf-8");
  let text = "";
  let size = 0;
  try {
    for await (const chunk of chunks(endpoint, response, signal)) {
      text += decoder.decode(chunk, { stream: true });
      size += chunk.length;
      if (size >= MAX_ERROR_BYTES) break;
    }
  } catch (error) {
    if (signal?.aborted) throw error;
  }
  return text;
}

async function* chunks(
  endpoint: Endpoint,
  response: Response,
  signal: AbortSignal | undefined,
): AsyncGenerator<Uint8Array, void, void> {
  if (!response.body) return;
  const reader = response.body.getReader();
  let size = 0;
  try {
    for (;;) {
      let result: Awaited<ReturnType<typeof reader.read>>;
      try {
        result = await reader.read();
      } catch (error) {
        throw interrupted(endpoint, error, signal);
      }
      if (result.done) return;
      noteActivity(signal);
      size += result.value.length;
      if (size > MAX_RESPONSE_BYTES) {
        throw failure(
          endpoint,
          "limit-exceeded",
          "response-too-large",
          `sent more than ${MAX_RESPONSE_BYTES} bytes`,
        );
      }
      yield result.value;
    }
  } finally {
    // Also when the reader of the events left early. Without it the
    // connection stays open until the server is done talking.
    reader.cancel().catch(() => {});
  }
}

// Whoever aborts with a GauntletError has said what happened, a timeout for
// one. Anything else is a cancellation.
export function abortError(signal: AbortSignal): GauntletError {
  return isGauntletError(signal.reason)
    ? signal.reason
    : new GauntletError("cancelled", "the call was cancelled");
}

// The error of fetch is quoted and not attached: its own message can hold a
// header value, and a logger prints causes.
function interrupted(
  endpoint: Endpoint,
  error: unknown,
  signal: AbortSignal | undefined,
): GauntletError {
  if (signal?.aborted) return abortError(signal);
  if (isGauntletError(error)) return error;
  const cause = error instanceof Error ? error.cause : undefined;
  const reason = cause === undefined ? "" : ` (${messageOf(cause)})`;
  return failure(
    endpoint,
    "unavailable",
    "network",
    `the connection failed: ${messageOf(error)}${reason}`,
  );
}
