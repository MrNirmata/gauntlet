import { GauntletError } from "../base/errors.ts";
import type {
  ModelClient,
  ModelEvent,
  ModelRequest,
  ModelResponse,
  StopReason,
  TextPart,
  ToolCallPart,
  Usage,
} from "./types.ts";

// Prompt tokens a provider charges extra for because it stored them. The
// contract has no field for them, and a cost worked out without them is too
// low, so they ride along on the object.
export type ModelUsage = Usage & { readonly cacheWriteInputTokens?: number };

type Slot =
  | { readonly type: "text"; text: string }
  | {
      readonly type: "tool-call";
      id: string | undefined;
      name: string | undefined;
      args: string;
      started: boolean;
    };

// Puts a streamed response together. The number of a slot is its place in
// the finished response, whatever order the parts arrive in. What it returns
// goes out as events, and the deltas of a call joined together are always its
// rawArguments.
export class PartAssembler {
  readonly #slots = new Map<number, Slot>();

  text(slot: number, text: string): ModelEvent[] {
    const held = this.#slots.get(slot);
    if (held && held.type !== "text") throw protocol("a part changed its type");
    if (held) held.text += text;
    else this.#slots.set(slot, { type: "text", text });
    return text === "" ? [] : [{ type: "text", text }];
  }

  call(
    slot: number,
    delta: {
      readonly id?: string | undefined;
      readonly name?: string | undefined;
      readonly args?: string | undefined;
    },
  ): ModelEvent[] {
    let held = this.#slots.get(slot);
    if (!held) {
      held = {
        type: "tool-call",
        id: undefined,
        name: undefined,
        args: "",
        started: false,
      };
      this.#slots.set(slot, held);
    }
    if (held.type !== "tool-call") throw protocol("a part changed its type");
    // Some servers repeat the id and the name on every chunk. Another value
    // is another call in the same place, and joining the two makes a third.
    if (delta.id) {
      if (held.id !== undefined && held.id !== delta.id) {
        throw protocol("a tool call changed its id");
      }
      held.id = delta.id;
    }
    if (delta.name) {
      if (held.name !== undefined && held.name !== delta.name) {
        throw protocol("a tool call changed its name");
      }
      held.name = delta.name;
    }
    held.args += delta.args ?? "";
    const { id, name } = held;
    if (id === undefined || name === undefined) return [];
    if (held.started) {
      return delta.args
        ? [{ type: "tool-call-delta", id, text: delta.args }]
        : [];
    }
    held.started = true;
    const start: ModelEvent = { type: "tool-call-start", id, name };
    return held.args === ""
      ? [start]
      : [start, { type: "tool-call-delta", id, text: held.args }];
  }

  textOf(slot: number): string {
    const held = this.#slots.get(slot);
    return held?.type === "text" ? held.text : "";
  }

  argumentsOf(slot: number): string {
    const held = this.#slots.get(slot);
    return held?.type === "tool-call" ? held.args : "";
  }

  parts(): (TextPart | ToolCallPart)[] {
    const slots = [...this.#slots].sort(([left], [right]) => left - right);
    return slots.map(([, slot]) =>
      slot.type === "text"
        ? { type: "text", text: slot.text }
        : toolCall(slot.id, slot.name, slot.args),
    );
  }
}

export function toolCall(
  id: string | undefined,
  name: string | undefined,
  rawArguments: string,
): ToolCallPart {
  // The result is sent back under the id. An id made up here would have to
  // be unique over a conversation this code does not see.
  if (!id) throw protocol("a tool call has no id");
  if (!name) throw protocol("a tool call has no name");
  return { type: "tool-call", id, name, rawArguments };
}

// The last step of every client, streaming or not, so that both give the
// same response.
export function finishResponse(
  parts: readonly (TextPart | ToolCallPart)[],
  stop: StopReason,
  usage: ModelUsage,
  model: string,
): ModelResponse {
  const content = parts.filter(
    (part) => part.type !== "text" || part.text !== "",
  );
  const ids = new Set<string>();
  for (const part of content) {
    if (part.type !== "tool-call") continue;
    if (ids.has(part.id)) throw protocol("two tool calls have the same id");
    ids.add(part.id);
  }
  return {
    content,
    // A caller that sees "tool-calls" waits for results of calls. With no
    // call there is nothing that could end the wait.
    stop: stop === "tool-calls" && ids.size === 0 ? "other" : stop,
    usage,
    model,
  };
}

export function protocol(message: string): GauntletError {
  return new GauntletError("corrupt", message);
}

// The events of a response that is already complete.
export function* responseEvents(
  response: ModelResponse,
  chunkChars: number = Number.POSITIVE_INFINITY,
): Generator<ModelEvent, void, void> {
  for (const part of response.content) {
    if (part.type === "text") {
      for (const text of slices(part.text, chunkChars)) {
        yield { type: "text", text };
      }
      continue;
    }
    yield { type: "tool-call-start", id: part.id, name: part.name };
    for (const text of slices(part.rawArguments, chunkChars)) {
      yield { type: "tool-call-delta", id: part.id, text };
    }
  }
  yield { type: "done", response };
}

function* slices(text: string, size: number): Generator<string, void, void> {
  for (let from = 0; from < text.length; ) {
    let to = Math.min(text.length, from + size);
    // Half a surrogate pair cannot be printed or encoded.
    if (to < text.length && /[\uD800-\uDBFF]/.test(text[to - 1] ?? "")) to += 1;
    yield text.slice(from, to);
    from = to;
  }
}

// Runs a stream to its end. With the Anthropic client this is the call to
// make when the exact argument text matters: see docs/models.md.
export async function collect(
  client: ModelClient,
  request: ModelRequest,
  signal?: AbortSignal,
): Promise<ModelResponse> {
  for await (const event of client.stream(request, signal)) {
    if (event.type === "done") return event.response;
  }
  throw new GauntletError(
    "unavailable",
    `${client.id}: the stream ended before the response was complete`,
    { details: { kind: "truncated-stream" } },
  );
}
