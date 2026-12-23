import { GauntletError } from "../base/errors.ts";
import { errorFields, providerFailure, type Reporter } from "./failure.ts";
import {
  argumentsForHistory,
  type JsonInput,
  JsonText,
  RawJson,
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

export const ANTHROPIC_VERSION = "2026-10-21";
// The version that still takes a temperature, on models that do.
const SAMPLING_VERSION = "2023-06-01";

const OWN_FIELDS = [
  "model",
  "max_tokens",
  "system",
  "messages",
  "tools",
  "temperature",
  "stream",
];

export type AnthropicOptions = ClientOptions & {
  readonly apiVersion?: string;
  // On by default. Without it the API parses each argument, may change it,
  // and streams its own text. Some proxies refuse the field.
  readonly eagerInputStreaming?: boolean;
};

// The Messages API.
export function anthropicClient(options: AnthropicOptions): ModelClient {
  const version = options.apiVersion ?? ANTHROPIC_VERSION;
  const eager = options.eagerInputStreaming ?? true;
  const extra = checkExtraBody(options, OWN_FIELDS);
  const codec: Codec = {
    path: "/v1/messages",
    headers: { "anthropic-version": version },
    encode(request, stream) {
      if (request.temperature !== undefined && version !== SAMPLING_VERSION) {
        throw new GauntletError(
          "invalid-argument",
          `${options.id}: API version ${version} refuses temperature. Leave it out, or set apiVersion to ${SAMPLING_VERSION} for a model that takes it`,
        );
      }
      return writeJson({
        ...encodeRequest(request, stream && eager),
        model: options.model,
        ...(stream ? { stream: true } : {}),
        ...extra,
      });
    },
    decode: (body, reporter) => decode(body, reporter, options.model),
    decoder: (reporter) => new Decoder(reporter),
  };
  return wireClient(options, codec);
}

function encodeRequest(
  request: ModelRequest,
  eager: boolean,
): { [key: string]: JsonInput } {
  // Instructions at the front are the system field. One that comes later is
  // a message with that role, which newer models take and older ones refuse.
  const first = request.messages.findIndex((item) => item.role !== "system");
  const lead = first === -1 ? request.messages.length : first;
  const system = request.messages.slice(0, lead).flatMap(encodeContent);
  const messages: JsonInput[] = [];
  for (const message of request.messages.slice(lead)) {
    const content = encodeContent(message);
    // The API refuses a message without content, and an empty text block.
    if (content.length > 0) messages.push({ role: message.role, content });
  }
  return {
    max_tokens: request.maxOutputTokens,
    ...(system.length > 0 ? { system } : {}),
    messages,
    ...(request.tools.length > 0
      ? {
          tools: request.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            input_schema: tool.inputSchema,
            ...(eager ? { eager_input_streaming: true } : {}),
          })),
        }
      : {}),
    ...(request.temperature === undefined
      ? {}
      : { temperature: request.temperature }),
  };
}

function encodeContent(message: Message): JsonInput[] {
  const blocks: JsonInput[] = [];
  for (const part of message.content) {
    if (part.type === "text") {
      if (part.text !== "") blocks.push({ type: "text", text: part.text });
    } else if (part.type === "tool-call") {
      blocks.push({
        type: "tool_use",
        id: part.id,
        name: part.name,
        input: new RawJson(argumentsForHistory(part.rawArguments)),
      });
    } else {
      blocks.push({
        type: "tool_result",
        tool_use_id: part.id,
        content: part.text,
        ...(part.isError ? { is_error: true } : {}),
      });
    }
  }
  return blocks;
}

function decode(body: JsonText, reporter: Reporter, model: string) {
  if (body.getString("type") === "error") {
    throw providerFailure(reporter, errorFields(body, undefined));
  }
  const parts: (TextPart | ToolCallPart)[] = [];
  for (const block of body.need("content").items()) {
    const type = block.need("type").string();
    if (type === "text") {
      parts.push({ type: "text", text: block.need("text").string() });
    } else if (type === "tool_use") {
      parts.push(
        toolCall(
          block.getString("id"),
          block.getString("name"),
          block.need("input").raw,
        ),
      );
    }
    // Thinking has no place in the contract. See docs/models.md.
  }
  return finishResponse(
    parts,
    stopReason(body.need("stop_reason").string()),
    new UsageReader().read(body.need("usage")).total(),
    body.getString("model") ?? model,
  );
}

function stopReason(reason: string): StopReason {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
      return "end";
    case "tool_use":
      return "tool-calls";
    case "max_tokens":
    case "model_context_window_exceeded":
      return "length";
    case "refusal":
      return "refusal";
    // pause_turn, schema_enforcement_failed, and what comes after them. None
    // of these says that a call may be run.
    default:
      return "other";
  }
}

// The counts in a stream are totals so far, and a later event repeats only
// some of them.
class UsageReader {
  #input: number | undefined;
  #output: number | undefined;
  #cacheRead = 0;
  #cacheWrite = 0;

  read(usage: JsonText): this {
    const count = (key: string): number | undefined => usage.get(key)?.count();
    this.#input = count("input_tokens") ?? this.#input;
    this.#output = count("output_tokens") ?? this.#output;
    this.#cacheRead = count("cache_read_input_tokens") ?? this.#cacheRead;
    this.#cacheWrite = count("cache_creation_input_tokens") ?? this.#cacheWrite;
    return this;
  }

  // message_start has an output count too, from before the model wrote. It is
  // dropped, so that a stream which never sends the real one is an error.
  begin(usage: JsonText): void {
    this.read(usage);
    this.#output = undefined;
  }

  // input_tokens leaves out what went through the cache. The other providers
  // count it in, and so does Usage.
  total(): ModelUsage {
    // Read as 0, a missing count would let a run past its token limit.
    if (this.#input === undefined || this.#output === undefined) {
      throw protocol("the response does not say how many tokens it used");
    }
    return {
      inputTokens: this.#input + this.#cacheRead + this.#cacheWrite,
      outputTokens: this.#output,
      cachedInputTokens: this.#cacheRead,
      ...(this.#cacheWrite > 0
        ? { cacheWriteInputTokens: this.#cacheWrite }
        : {}),
    };
  }
}

type Block = {
  readonly type: string;
  // input as content_block_start had it: {} in every stream of the API.
  readonly placeholder: string;
  open: boolean;
};

class Decoder implements StreamDecoder {
  readonly #reporter: Reporter;
  readonly #parts = new PartAssembler();
  readonly #blocks = new Map<number, Block>();
  readonly #usage = new UsageReader();
  #model: string | undefined;
  #stop: StopReason | undefined;

  constructor(reporter: Reporter) {
    this.#reporter = reporter;
  }

  push(event: { readonly data: string }): readonly ModelEvent[] {
    const data = JsonText.parse(event.data);
    const type = data.need("type").string();
    if (type === "error") {
      throw providerFailure(this.#reporter, errorFields(data, undefined));
    }
    if (type === "message_start") {
      const message = data.need("message");
      this.#model = message.need("model").string();
      this.#usage.begin(message.need("usage"));
      return [];
    }
    if (!/^(?:content_block|message)_/.test(type)) return [];
    if (this.#model === undefined) {
      throw protocol(`${type} came before message_start`);
    }
    switch (type) {
      case "content_block_start":
        return this.#startBlock(data);
      case "content_block_delta":
        return this.#delta(data);
      case "content_block_stop":
        this.#block(data).open = false;
        return [];
      case "message_delta": {
        const reason = data.need("delta").getString("stop_reason");
        if (reason !== undefined) this.#stop = stopReason(reason);
        const usage = data.get("usage");
        if (usage) this.#usage.read(usage);
        return [];
      }
      case "message_stop":
        return this.#finish(this.#model);
      default:
        return [];
    }
  }

  #startBlock(data: JsonText): ModelEvent[] {
    const index = data.need("index").count();
    if (this.#blocks.has(index)) throw protocol("a block started twice");
    const content = data.need("content_block");
    const type = content.need("type").string();
    this.#blocks.set(index, {
      type,
      placeholder: type === "tool_use" ? content.need("input").raw : "",
      open: true,
    });
    if (type === "text") {
      return this.#parts.text(index, content.getString("text") ?? "");
    }
    if (type !== "tool_use") return [];
    const id = content.getString("id");
    const name = content.getString("name");
    if (!id || !name) throw protocol("a tool call has no id or no name");
    return this.#parts.call(index, { id, name });
  }

  #delta(data: JsonText): ModelEvent[] {
    const block = this.#block(data);
    if (!block.open) throw protocol("a delta for a block that has stopped");
    const index = data.need("index").count();
    const delta = data.need("delta");
    const type = delta.need("type").string();
    if (type === "text_delta" && block.type === "text") {
      return this.#parts.text(index, delta.need("text").string());
    }
    if (type === "input_json_delta" && block.type === "tool_use") {
      const args = delta.need("partial_json").string();
      return this.#parts.call(index, { args });
    }
    return [];
  }

  #block(data: JsonText): Block {
    const block = this.#blocks.get(data.need("index").count());
    if (!block) throw protocol("an event for a block that never started");
    return block;
  }

  #finish(model: string): ModelEvent[] {
    if (this.#stop === undefined) {
      throw protocol("message_stop came without a stop reason");
    }
    const events: ModelEvent[] = [];
    for (const [index, block] of this.#blocks) {
      if (block.type !== "tool_use" || this.#stop !== "tool-calls") continue;
      if (block.open) throw protocol("a tool call was never closed");
      // A tool without arguments streams no text for them, and {} is what the
      // API says the input is. Only when the model finished: a call cut off
      // before its first argument looks the same.
      if (this.#parts.argumentsOf(index) === "") {
        events.push(...this.#parts.call(index, { args: block.placeholder }));
      }
    }
    events.push({
      type: "done",
      response: finishResponse(
        this.#parts.parts(),
        this.#stop,
        this.#usage.total(),
        model,
      ),
    });
    return events;
  }
}
