import { errorFields, providerFailure, type Reporter } from "./failure.ts";
import { type JsonInput, JsonText, writeJson } from "./json-text.ts";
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
  ModelResponse,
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
  "input",
  "tools",
  "max_output_tokens",
  "temperature",
  "store",
  "stream",
  "background",
  "previous_response_id",
  "conversation",
];

// The Responses API, used without its server-side state: the conversation is
// in the request, as it is for every other client.
export function openAiResponsesClient(options: ClientOptions): ModelClient {
  const extra = checkExtraBody(options, OWN_FIELDS);
  const codec: Codec = {
    path: "/responses",
    headers: {},
    encode: (request, stream) =>
      writeJson({
        ...encodeRequest(request),
        model: options.model,
        ...(stream ? { stream: true } : {}),
        ...extra,
      }),
    decode: (body, reporter) =>
      finish(body, itemsOf(body), reporter, options.model),
    decoder: (reporter) => new Decoder(reporter, options.model),
  };
  return wireClient(options, codec);
}

function encodeRequest(request: ModelRequest): { [key: string]: JsonInput } {
  return {
    input: request.messages.flatMap(encodeMessage),
    ...(request.tools.length > 0
      ? {
          tools: request.tools.map((tool) => ({
            type: "function",
            name: tool.name,
            description: tool.description,
            parameters: tool.inputSchema,
            // Left out, the API rewrites the schema when it can and holds the
            // model to it, and then nothing downstream is being tested.
            strict: false,
          })),
        }
      : {}),
    max_output_tokens: request.maxOutputTokens,
    ...(request.temperature === undefined
      ? {}
      : { temperature: request.temperature }),
    // The default keeps every conversation at the provider for 30 days.
    store: false,
  };
}

function encodeMessage(message: Message): JsonInput[] {
  const items: JsonInput[] = [];
  for (const part of message.content) {
    if (part.type === "text") {
      if (part.text !== "") {
        items.push({ role: message.role, content: part.text });
      }
    } else if (part.type === "tool-call") {
      items.push({
        type: "function_call",
        call_id: part.id,
        name: part.name,
        arguments: part.rawArguments,
      });
    } else {
      items.push({
        type: "function_call_output",
        call_id: part.id,
        output: part.text,
      });
    }
  }
  return items;
}

type OutputPart = {
  // output_index and content_index in one number, in order.
  readonly slot: number;
  readonly refusal: boolean;
  readonly part: TextPart | ToolCallPart;
};

const PARTS_PER_ITEM = 4096;

function slotOf(output: number, content: number): number {
  if (content >= PARTS_PER_ITEM) {
    throw protocol(`an output item has more than ${PARTS_PER_ITEM} parts`);
  }
  return output * PARTS_PER_ITEM + content;
}

function itemsOf(response: JsonText): Map<number, JsonText> {
  return new Map(response.get("output")?.items().entries());
}

function readItem(output: number, item: JsonText): OutputPart[] {
  const type = item.need("type").string();
  if (type === "function_call") {
    const part = toolCall(
      item.getString("call_id"),
      item.getString("name"),
      item.need("arguments").string(),
    );
    return [{ slot: slotOf(output, 0), refusal: false, part }];
  }
  if (type !== "message") return [];
  const parts: OutputPart[] = [];
  for (const [index, content] of item.need("content").items().entries()) {
    const kind = content.need("type").string();
    if (kind !== "output_text" && kind !== "refusal") continue;
    const text = content.need(kind === "refusal" ? "refusal" : "text").string();
    parts.push({
      slot: slotOf(output, index),
      refusal: kind === "refusal",
      part: { type: "text", text },
    });
  }
  return parts;
}

function finish(
  response: JsonText,
  items: ReadonlyMap<number, JsonText>,
  reporter: Reporter,
  model: string,
): ModelResponse {
  const status = response.need("status").string();
  if (status === "failed") {
    throw providerFailure(reporter, errorFields(response, undefined));
  }
  if (status !== "completed" && status !== "incomplete") {
    throw protocol(`the response has status ${JSON.stringify(status)}`);
  }
  const parts = [...items].flatMap(([output, item]) => readItem(output, item));
  parts.sort((left, right) => left.slot - right.slot);
  let stop: StopReason;
  if (parts.some((part) => part.refusal)) stop = "refusal";
  else if (status === "completed") {
    stop = parts.some(({ part }) => part.type === "tool-call")
      ? "tool-calls"
      : "end";
  } else {
    const reason = response.get("incomplete_details")?.getString("reason");
    stop =
      reason === "max_output_tokens"
        ? "length"
        : reason === "content_filter"
          ? "refusal"
          : "other";
  }
  return finishResponse(
    parts.map(({ part }) => part),
    stop,
    readUsage(response.need("usage")),
    response.getString("model") ?? model,
  );
}

function readUsage(usage: JsonText): ModelUsage {
  const details = usage.get("input_tokens_details");
  const written = details?.get("cache_write_tokens")?.count() ?? 0;
  return {
    inputTokens: usage.need("input_tokens").count(),
    outputTokens: usage.need("output_tokens").count(),
    cachedInputTokens: details?.get("cached_tokens")?.count() ?? 0,
    ...(written > 0 ? { cacheWriteInputTokens: written } : {}),
  };
}

class Decoder implements StreamDecoder {
  readonly #reporter: Reporter;
  readonly #model: string;
  readonly #parts = new PartAssembler();
  readonly #finished = new Map<number, JsonText>();

  constructor(reporter: Reporter, model: string) {
    this.#reporter = reporter;
    this.#model = model;
  }

  push(event: { readonly data: string }): readonly ModelEvent[] {
    const data = JsonText.parse(event.data);
    switch (data.need("type").string()) {
      // The fields of the error are on the event itself.
      case "error":
        throw providerFailure(this.#reporter, errorFields(data, undefined));
      case "response.failed":
        throw providerFailure(
          this.#reporter,
          errorFields(data.need("response"), undefined),
        );
      case "response.output_item.added": {
        const item = data.need("item");
        if (item.getString("type") !== "function_call") return [];
        return this.#parts.call(this.#slot(data), {
          id: item.getString("call_id"),
          name: item.getString("name"),
          args: item.getString("arguments"),
        });
      }
      case "response.function_call_arguments.delta":
        return this.#parts.call(this.#slot(data), {
          args: data.need("delta").string(),
        });
      case "response.output_text.delta":
      case "response.refusal.delta":
        return this.#parts.text(this.#slot(data), data.need("delta").string());
      case "response.output_item.done": {
        const output = data.need("output_index").count();
        this.#finished.set(output, data.need("item"));
        return this.#settle(output, data.need("item"));
      }
      case "response.completed":
      case "response.incomplete":
        return this.#finish(data.need("response"));
      default:
        return [];
    }
  }

  #slot(data: JsonText): number {
    return slotOf(
      data.need("output_index").count(),
      data.get("content_index")?.count() ?? 0,
    );
  }

  // The finished item repeats what was streamed. When the two differ, a
  // caller that acted on the deltas and one that reads the response would
  // run different calls.
  #settle(output: number, item: JsonText): ModelEvent[] {
    const events: ModelEvent[] = [];
    for (const { slot, part } of readItem(output, item)) {
      const whole = part.type === "text" ? part.text : part.rawArguments;
      const streamed =
        part.type === "text"
          ? this.#parts.textOf(slot)
          : this.#parts.argumentsOf(slot);
      if (streamed !== "" && streamed !== whole) {
        throw protocol("a finished item is not what was streamed");
      }
      const rest = streamed === "" ? whole : "";
      events.push(
        ...(part.type === "text"
          ? this.#parts.text(slot, rest)
          : this.#parts.call(slot, {
              id: part.id,
              name: part.name,
              args: rest,
            })),
      );
    }
    return events;
  }

  #finish(response: JsonText): ModelEvent[] {
    // Servers that copy this API leave the output of the last event empty.
    const listed = itemsOf(response);
    const items = listed.size > 0 ? listed : this.#finished;
    const events = [...items].flatMap(([output, item]) =>
      this.#settle(output, item),
    );
    const finished = finish(response, items, this.#reporter, this.#model);
    const streamed = this.#parts.parts().filter(isWritten).length;
    if (streamed !== finished.content.length) {
      throw protocol("the response left out a part that was streamed");
    }
    events.push({ type: "done", response: finished });
    return events;
  }
}

function isWritten(part: TextPart | ToolCallPart): boolean {
  return part.type !== "text" || part.text !== "";
}
