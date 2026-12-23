import type { Clock } from "../base/clock.ts";
import { GauntletError, isGauntletError } from "../base/errors.ts";
import type { JsonObject } from "../base/json.ts";
import { failure, type Reporter } from "./failure.ts";
import { type Endpoint, type Fetch, postJson, postStream } from "./http.ts";
import { JsonText } from "./json-text.ts";
import type { CostFunction } from "./prices.ts";
import type { SseEvent } from "./sse.ts";
import type {
  ModelClient,
  ModelEvent,
  ModelRequest,
  ModelResponse,
} from "./types.ts";

export type ClientOptions = {
  // provider/model, as it is written in a config file.
  readonly id: string;
  // The name the provider knows the model by.
  readonly model: string;
  // Without a slash at the end.
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly fetch: Fetch;
  // Only for a Retry-After that is a date.
  readonly clock: Clock;
  readonly cost?: CostFunction;
  // Fields to add to every request body, such as output_config or reasoning.
  // A field the client writes itself is refused here.
  readonly extraBody?: JsonObject;
};

// What differs between the wire formats. Everything here is a function of
// its input: the connection, the limits, and the errors are in one place.
export type Codec = {
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  encode(request: ModelRequest, stream: boolean): string;
  decode(body: JsonText, reporter: Reporter): ModelResponse;
  decoder(reporter: Reporter): StreamDecoder;
};

export type StreamDecoder = {
  // Ends with a "done" event when the terminal event of the format arrived,
  // and only then.
  push(event: SseEvent): readonly ModelEvent[];
};

export function wireClient(options: ClientOptions, codec: Codec): ModelClient {
  const { apiKey } = options;
  // fetch puts a header value it refuses into its error message.
  if (apiKey !== undefined && !/^[\x21-\x7e]+$/.test(apiKey)) {
    throw new GauntletError(
      "invalid-config",
      `${options.id}: the API key is empty or has characters a header cannot hold`,
    );
  }
  const endpoint: Endpoint = {
    provider: options.id,
    url: `${options.baseUrl}${codec.path}`,
    headers: {
      ...codec.headers,
      ...(apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` }),
    },
    secrets: apiKey === undefined ? [] : [apiKey],
    fetch: options.fetch,
    clock: options.clock,
  };
  const encode = (request: ModelRequest, stream: boolean): string => {
    if (
      !Number.isSafeInteger(request.maxOutputTokens) ||
      request.maxOutputTokens < 1
    ) {
      throw new GauntletError(
        "invalid-argument",
        "maxOutputTokens must be a positive integer",
      );
    }
    return codec.encode(request, stream);
  };
  return {
    id: options.id,
    async generate(request, signal) {
      const text = await postJson(endpoint, encode(request, false), signal);
      return checked(endpoint, () =>
        codec.decode(JsonText.parse(text), endpoint),
      );
    },
    async *stream(request, signal) {
      const decoder = codec.decoder(endpoint);
      const events = postStream(endpoint, encode(request, true), signal);
      for await (const event of events) {
        for (const item of checked(endpoint, () => decoder.push(event))) {
          yield item;
          if (item.type === "done") return;
        }
      }
      throw failure(
        endpoint,
        "unavailable",
        "truncated-stream",
        "the stream ended before the response was complete",
      );
    },
    cost: (usage) => options.cost?.(usage),
  };
}

// The readers say what is wrong with the text. Here it becomes a fault of
// the provider, which another attempt may not have.
function checked<T>(endpoint: Endpoint, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (!isGauntletError(error, "corrupt")) throw error;
    throw failure(
      endpoint,
      "unavailable",
      "protocol",
      `sent a response that cannot be read: ${error.message}`,
    );
  }
}

export function checkExtraBody(
  options: ClientOptions,
  own: readonly string[],
): JsonObject {
  const extra = options.extraBody ?? {};
  for (const key of Object.keys(extra)) {
    if (own.includes(key)) {
      throw new GauntletError(
        "invalid-config",
        `${options.id}: extraBody cannot set "${key}", the client does`,
      );
    }
  }
  return extra;
}
