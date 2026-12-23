import type { Json, JsonObject } from "../base/json.ts";

export type ToolSpec = {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonObject;
};

export type TextPart = { readonly type: "text"; readonly text: string };

export type ToolCallPart = {
  readonly type: "tool-call";
  readonly id: string;
  readonly name: string;
  // The arguments as the model wrote them. They are parsed in one place, the
  // runtime, by the strict parser. A client that has already parsed them has
  // already picked a side on duplicate keys.
  readonly rawArguments: string;
};

export type ToolResultPart = {
  readonly type: "tool-result";
  readonly id: string;
  readonly name: string;
  readonly text: string;
  readonly isError: boolean;
};

export type Message =
  | { readonly role: "system"; readonly content: readonly TextPart[] }
  | {
      readonly role: "user";
      readonly content: readonly (TextPart | ToolResultPart)[];
    }
  | {
      readonly role: "assistant";
      readonly content: readonly (TextPart | ToolCallPart)[];
    };

export type Usage = {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
};

export type StopReason = "end" | "tool-calls" | "length" | "refusal" | "other";

export type ModelRequest = {
  readonly messages: readonly Message[];
  readonly tools: readonly ToolSpec[];
  readonly maxOutputTokens: number;
  readonly temperature?: number;
  readonly seed?: number;
  readonly metadata?: Readonly<Record<string, Json>>;
};

export type ModelResponse = {
  readonly content: readonly (TextPart | ToolCallPart)[];
  readonly stop: StopReason;
  readonly usage: Usage;
  // What the provider says it ran, which is not always what was asked for.
  readonly model: string;
};

export type ModelEvent =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "tool-call-start";
      readonly id: string;
      readonly name: string;
    }
  | {
      readonly type: "tool-call-delta";
      readonly id: string;
      readonly text: string;
    }
  | { readonly type: "done"; readonly response: ModelResponse };

export type ModelClient = {
  // provider/model, as it is written in a config file.
  readonly id: string;
  generate(request: ModelRequest, signal?: AbortSignal): Promise<ModelResponse>;
  stream(
    request: ModelRequest,
    signal?: AbortSignal,
  ): AsyncIterable<ModelEvent>;
  // US dollars. undefined when the price of the model is not known: an unknown
  // cost is not zero.
  cost(usage: Usage): number | undefined;
};
