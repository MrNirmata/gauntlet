import { errorFields, providerFailure, type Reporter } from "./failure.ts";
import {
  argumentsForHistory,
  type JsonInput,
  JsonText,
  writeJson,
} from "./json-text.ts";
import {
  finishResponse,
  type ModelUsage,
  PartAssembler,
  protocol,
  toolCall,
} from "./parts.ts";
import type {
  Message,
  ModelClient,
  ModelEvent,
  ModelRequest,
  StopReason,
  TextPart,
  ToolCallPart,
} from "./types.ts";
import {
  type ClientOptions,
  type Codec,
  checkExtraBody,
  type StreamDecoder,
  wireClient,
} from "./wire.ts";

const OWN_FIELDS = [
  "model",
  "messages",
  "tools",
  "max_tokens",
  "max_completion_tokens",
  "temperature",
  "seed",
  "stream",
  "stream_options",
  "n",
];

export type OpenAiChatOptions = ClientOptions & {
  // "openai" is the API itself. "compatible" is a server that copies it.
  // Those know the older max_tokens, and several parse the arguments of an
  // earlier call and refuse the request when they are not JSON.
  readonly dialect: "openai" | "compatible";
};

// The Chat Completions API.
export function openAiChatClient(options: OpenAiChatOptions): ModelClient {
  const extra = checkExtraBody(options, OWN_FIELDS);
  const compatible = options.dialect === "compatible";
  const codec: Codec = {
    path: "/chat/completions",
    headers: {},
    encode: (request, stream) =>
      writeJson({
        ...encodeRequest(request, compatible),
        model: options.model,
        // The usage of a stream is sent only when it is asked for.
        ...(stream
          ? { stream: true, stream_options: { include_usage: true } }
          : {}),
        ...extra,
      }),
    decode: (body, reporter) => decode(body, reporter, options.model),
    decoder: (reporter) => new Decoder(reporter, options.model),
  };
  return wireClient(options, codec);
}

function encodeRequest(
  request: ModelRequest,
  compatible: boolean,
): { [key: string]: JsonInput } {
  return {
    messages: request.messages.flatMap((message) =>
      encodeMessage(message, compatible),
    ),
    ...(request.tools.length > 0
      ? {
          tools: request.tools.map((tool) => ({
            type: "function",
            function: {
              name: tool.name,
              description: tool.description,
              parameters: tool.inputSchema,
            },
          })),
        }
      : {}),
    [compatible ? "max_tokens" : "max_completion_tokens"]:
      request.maxOutputTokens,
    ...(request.temperature === undefined
      ? {}
      : { temperature: request.temperature }),
    ...(request.seed === undefined ? {} : { seed: request.seed }),
  };
}

function encodeMessage(message: Message, compatible: boolean): JsonInput[] {
  const messages: JsonInput[] = [];
  let texts: string[] = [];
  const calls: JsonInput[] = [];
  const flush = (): void => {
    if (texts.length === 0 && calls.length === 0) return;
    messages.push({
      role: message.role,
      content:
        texts.length === 0
          ? null
          : texts.length === 1
            ? (texts[0] ?? "")
            : texts.map((text) => ({ type: "text", text })),
      ...(calls.length > 0 ? { tool_calls: calls } : {}),
    });
    texts = [];
  };
  for (const part of message.content) {
    if (part.type === "text") {
      if (part.text !== "") texts.push(part.text);
    } else if (part.type === "tool-call") {
      calls.push({
        id: part.id,
        type: "function",
        function: {
          name: part.name,
          arguments: compatible
            ? argumentsForHistory(part.rawArguments)
            : part.rawArguments,
        },
      });
    } else {
      // A result is a message of its own here, and the text around it keeps
      // its place.
      flush();
      messages.push({
        role: "tool",
        tool_call_id: part.id,
        content: part.text,
      });
    }
  }
  flush();
  return messages;
}

// Slots of the assembler. A response has at most one text and one refusal.
const TEXT = 0;
const REFUSAL = 1;
const FIRST_CALL = 2;

function decode(body: JsonText, reporter: Reporter, model: string) {
  // Some gateways put the error of the server behind them in a 200.
  if (body.get("error")) {
    throw providerFailure(reporter, errorFields(body, undefined));
  }
  const choice = body.need("choices").items()[0];
  if (!choice) throw protocol("the response has no choice");
  const message = choice.need("message");
  const parts: (TextPart | ToolCallPart)[] = [];
  const text = message.getString("content") ?? "";
  const refusal = message.getString("refusal") ?? "";
  parts.push({ type: "text", text }, { type: "text", text: refusal });
  for (const call of message.get("tool_calls")?.items() ?? []) {
    const body = call.need("function");
    parts.push(
      toolCall(
        call.getString("id"),
        body.getString("name"),
        argumentText(body.get("arguments")) ?? "",
      ),
    );
  }
  return finishResponse(
    parts,
    stopReason(
      choice.need("finish_reason").string(),
      refusal !== "",
      parts.some((part) => part.type === "tool-call"),
    ),
    readUsage(body.get("usage")),
    body.getString("model") ?? model,
  );
}

// A string holds what the model wrote. A server that sends an object has
// parsed it already, and its own text is the closest there is.
function argumentText(value: JsonText | undefined): string | undefined {
  return value?.kind === "string" ? value.string() : value?.raw;
}

function stopReason(
  reason: string,
  refused: boolean,
  called: boolean,
): StopReason {
  if (refused) return "refusal";
  switch (reason) {
    // Servers that force a call, and some that do not, end it with "stop".
    case "stop":
      return called ? "tool-calls" : "end";
    case "tool_calls":
    case "function_call":
      return "tool-calls";
    case "length":
      return "length";
    case "content_filter":
      return "refusal";
    default:
      return "other";
  }
}

function readUsage(usage: JsonText | undefined): ModelUsage {
  // A token limit that counts nothing never stops anyone.
  if (!usage) throw protocol("the response has no usage");
  const details = usage.get("prompt_tokens_details");
  const written = details?.get("cache_write_tokens")?.count() ?? 0;
  return {
    inputTokens: usage.need("prompt_tokens").count(),
    outputTokens: usage.need("completion_tokens").count(),
    cachedInputTokens: details?.get("cached_tokens")?.count() ?? 0,
    ...(written > 0 ? { cacheWriteInputTokens: written } : {}),
  };
}

class Decoder implements StreamDecoder {
  readonly #reporter: Reporter;
  readonly #parts = new PartAssembler();
  #model: string;
  #finish: string | undefined;
  #usage: JsonText | undefined;

  constructor(reporter: Reporter, model: string) {
    this.#reporter = reporter;
    this.#model = model;
  }

  push(event: { readonly data: string }): readonly ModelEvent[] {
    if (event.data === "[DONE]") return [this.#done()];
    const data = JsonText.parse(event.data);
    if (data.get("error")) {
      throw providerFailure(this.#reporter, errorFields(data, undefined));
    }
    this.#model = data.getString("model") || this.#model;
    this.#usage = data.get("usage") ?? this.#usage;
    const events: ModelEvent[] = [];
    // The chunk with the usage has no choice in it.
    const choice = data.get("choices")?.items()[0];
    if (!choice) return events;
    this.#finish = choice.getString("finish_reason") ?? this.#finish;
    const delta = choice.get("delta");
    if (!delta) return events;
    events.push(
      ...this.#parts.text(TEXT, delta.getString("content") ?? ""),
      ...this.#parts.text(REFUSAL, delta.getString("refusal") ?? ""),
    );
    const calls = delta.get("tool_calls")?.items() ?? [];
    for (const [position, call] of calls.entries()) {
      // Without an index the place in the list is all there is. When that
      // guess is wrong the ids differ, and the assembler refuses.
      const index = call.get("index")?.count() ?? position;
      const body = call.get("function");
      events.push(
        ...this.#parts.call(FIRST_CALL + index, {
          id: call.getString("id"),
          name: body?.getString("name"),
          args: argumentText(body?.get("arguments")),
        }),
      );
    }
    return events;
  }

  #done(): ModelEvent {
    if (this.#finish === undefined) {
      throw protocol("[DONE] came without a finish reason");
    }
    const parts = this.#parts.parts();
    return {
      type: "done",
      response: finishResponse(
        parts,
        stopReason(
          this.#finish,
          this.#parts.textOf(REFUSAL) !== "",
          parts.some((part) => part.type === "tool-call"),
        ),
        readUsage(this.#usage),
        this.#model,
      ),
    };
  }
}
