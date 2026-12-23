import type { Clock } from "../base/clock.ts";
import { GauntletError } from "../base/errors.ts";
import type { JsonObject } from "../base/json.ts";
import { abortError } from "./http.ts";
import type { ModelUsage } from "./parts.ts";
import { collect, finishResponse, responseEvents } from "./parts.ts";
import type { CostFunction } from "./prices.ts";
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

export type ScriptedCall = {
  readonly name: string;
  // Text goes out as it is, valid or not. An object is written as JSON.
  readonly args: string | JsonObject;
  // call_<number of the model call>_<place in the reply>, both from 1, when
  // left out.
  readonly id?: string;
};

export type ScriptedReply = {
  readonly text?: string;
  readonly calls?: readonly ScriptedCall[];
  // What a provider would say about such a reply, when left out.
  readonly stop?: StopReason;
  // 1 token in and 1 out when left out.
  readonly usage?: ModelUsage;
};

export type ScriptedFault =
  | { readonly type: "error"; readonly error: GauntletError }
  // The stream breaks off after this many events.
  | { readonly type: "cut"; readonly afterEvents: number }
  // This long before every event.
  | { readonly type: "slow"; readonly eventMs: number; readonly clock: Clock };

export type Script =
  | readonly ScriptedReply[]
  | ((
      request: ModelRequest,
      // From 1.
      call: number,
    ) => ScriptedReply | Promise<ScriptedReply>);

export type ScriptedOptions = {
  readonly id?: string;
  // By number of the call, from 1. A call that fails uses up its reply.
  readonly faults?: Readonly<Record<number, ScriptedFault>>;
  // Characters in one text or argument event.
  readonly chunkChars?: number;
  // 0 when left out: a script costs nothing.
  readonly cost?: CostFunction;
};

// Requests kept to look at. A script that is a function can run for ever.
export const MAX_KEPT_REQUESTS = 10_000;

// A model that says what it is told to. The same script gives the same
// events every time.
export class ScriptedModel implements ModelClient {
  readonly id: string;
  readonly #script: Script;
  readonly #options: ScriptedOptions;
  readonly #requests: ModelRequest[] = [];
  #calls = 0;

  constructor(script: Script, options: ScriptedOptions = {}) {
    this.id = options.id ?? "scripted/model";
    this.#script = script;
    this.#options = options;
  }

  get calls(): number {
    return this.#calls;
  }

  // The first MAX_KEPT_REQUESTS of them.
  get requests(): readonly ModelRequest[] {
    return this.#requests;
  }

  generate(
    request: ModelRequest,
    signal?: AbortSignal,
  ): Promise<ModelResponse> {
    return collect(this, request, signal);
  }

  async *stream(
    request: ModelRequest,
    signal?: AbortSignal,
  ): AsyncGenerator<ModelEvent, void, void> {
    if (signal?.aborted) throw abortError(signal);
    this.#calls += 1;
    const call = this.#calls;
    if (this.#requests.length < MAX_KEPT_REQUESTS) this.#requests.push(request);
    const fault = this.#options.faults?.[call];
    if (fault?.type === "error") throw fault.error;
    const response = this.#respond(await this.#reply(request, call), call);
    let sent = 0;
    for (const event of responseEvents(response, this.#options.chunkChars)) {
      if (fault?.type === "cut" && sent >= fault.afterEvents) {
        throw new GauntletError(
          "unavailable",
          `${this.id}: the stream ended before the response was complete`,
          { details: { kind: "truncated-stream" } },
        );
      }
      if (fault?.type === "slow") {
        await fault.clock.sleep(fault.eventMs, signal);
      }
      if (signal?.aborted) throw abortError(signal);
      yield event;
      sent += 1;
    }
  }

  cost(usage: Usage): number | undefined {
    return this.#options.cost ? this.#options.cost(usage) : 0;
  }

  async #reply(request: ModelRequest, call: number): Promise<ScriptedReply> {
    if (typeof this.#script === "function") return this.#script(request, call);
    const reply = this.#script[call - 1];
    if (reply) return reply;
    throw new GauntletError(
      "not-found",
      `${this.id}: call ${call}, and the script has ${this.#script.length} replies`,
    );
  }

  #respond(reply: ScriptedReply, call: number): ModelResponse {
    const parts: (TextPart | ToolCallPart)[] = [];
    if (reply.text !== undefined)
      parts.push({ type: "text", text: reply.text });
    for (const [index, item] of (reply.calls ?? []).entries()) {
      parts.push({
        type: "tool-call",
        id: item.id ?? `call_${call}_${index + 1}`,
        name: item.name,
        rawArguments:
          typeof item.args === "string" ? item.args : JSON.stringify(item.args),
      });
    }
    return finishResponse(
      parts,
      reply.stop ?? (reply.calls?.length ? "tool-calls" : "end"),
      reply.usage ?? { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 },
      this.id,
    );
  }
}
