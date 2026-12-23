import type { Clock } from "../base/clock.ts";
import { GauntletError, toGauntletError } from "../base/errors.ts";
import type { ModelRequest, ModelResponse } from "../models/types.ts";
import type { ReadyAgent } from "./agent.ts";
import { storeCalls } from "./calls.ts";
import {
  chooseCut,
  contextTokens,
  requestTokens,
  summaryRequest,
} from "./context.ts";
import type { Reserved } from "./events.ts";
import { settle } from "./execute.ts";
import { allowModelCall, costOf, type Stop } from "./limits.ts";
import type { RunLog } from "./run-log.ts";
import type { RunState } from "./state.ts";
import { errorText, preview } from "./text.ts";

// Workers that may be lost during one request. A request that takes the
// process down each time is not made for ever.
const MAX_ATTEMPTS = 5;
const MAX_SUMMARY_TOKENS = 4096;
const MAX_PARTIAL_CHARS = 20_000;
// Past what preview reads for a text of that length, so that it knows that the
// text goes on.
const MAX_HELD_CHARS = 3 * MAX_PARTIAL_CHARS;
const STOPS = ["end", "tool-calls", "length", "refusal", "other"];

// A stop, or "unavailable" when the model may answer later, or undefined when
// the state has to be looked at again.
export type StepOutcome = Stop | "unavailable" | undefined;

type Purpose = "step" | "compaction";

export class ModelStep {
  readonly #log: RunLog;
  readonly #ready: ReadyAgent;
  readonly #clock: Clock;
  readonly #signal: AbortSignal;

  constructor(
    log: RunLog,
    ready: ReadyAgent,
    options: { readonly clock: Clock; readonly signal: AbortSignal },
  ) {
    this.#log = log;
    this.#ready = ready;
    this.#clock = options.clock;
    this.#signal = options.signal;
  }

  async run(state: RunState): Promise<StepOutcome> {
    const { agent, specs, maxOutputTokens, maxArgumentBytes } = this.#ready;
    const tokens = contextTokens(state, specs);
    if (tokens > this.#ready.contextTokens) return this.#compact(state, tokens);
    const allowance = allowModelCall(
      state,
      agent.model,
      tokens,
      maxOutputTokens,
    );
    if (!allowance.ok) return allowance;
    const response = await this.#ask("step", allowance.reserved, {
      messages: state.messages,
      tools: specs,
      maxOutputTokens: allowance.maxOutputTokens,
      ...(agent.temperature === undefined
        ? {}
        : { temperature: agent.temperature }),
      metadata: { run: state.runId, step: state.steps + 1 },
    });
    if (!isResponse(response)) return response;
    const stored = storeCalls(response.content, maxArgumentBytes);
    await this.#log.own((now, epoch) => [
      {
        type: "model.responded",
        data: {
          epoch,
          step: now.steps + 1,
          ...stored,
          ...this.#used(response),
          stop: response.stop,
        },
      },
    ]);
    return undefined;
  }

  // Replaces the earlier steps by a summary, which is a model call like any
  // other: it is journaled, counted, and made again after a crash.
  async #compact(state: RunState, tokens: number): Promise<StepOutcome> {
    const { agent, maxOutputTokens, contextTokens: most } = this.#ready;
    const keepFrom = chooseCut(state.messages, most / 2);
    if (keepFrom === undefined) {
      return {
        stop: "token-limit",
        detail: `the context has about ${tokens} tokens, the agent allows ${most}, and there is no earlier step to remove`,
      };
    }
    const wanted = Math.min(maxOutputTokens, MAX_SUMMARY_TOKENS);
    const draft = summaryRequest(state.messages, keepFrom, wanted);
    const allowance = allowModelCall(
      state,
      agent.model,
      requestTokens(draft),
      wanted,
    );
    if (!allowance.ok) return allowance;
    const response = await this.#ask("compaction", allowance.reserved, {
      ...draft,
      maxOutputTokens: allowance.maxOutputTokens,
      metadata: { run: state.runId, step: state.steps + 1, summary: true },
    });
    if (!isResponse(response)) return response;
    const text = response.content
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("")
      .toWellFormed()
      .trim();
    const isCut = response.stop === "length";
    const usable = text !== "" && (isCut || response.stop === "end");
    await this.#log.own((now, epoch) => [
      {
        type: "context.compacted",
        data: {
          epoch,
          step: now.steps + 1,
          keepFrom,
          // The steps are gone either way. The model has to know that it
          // does not see them, or it takes the gap for the beginning.
          summary: usable
            ? `${text}${isCut ? "\n[The summary was cut off here.]" : ""}`
            : "[Earlier steps were removed to save room, and no summary of them could be made.]",
          ...this.#used(response),
        },
      },
    ]);
    return undefined;
  }

  #used(response: ModelResponse) {
    const { inputTokens, outputTokens, cachedInputTokens } = response.usage;
    return {
      usage: { inputTokens, outputTokens, cachedInputTokens },
      model: response.model.toWellFormed(),
      costUsd: costOf(this.#ready.agent.model, response.usage),
    };
  }

  async #ask(
    purpose: Purpose,
    reserved: Reserved,
    request: ModelRequest,
  ): Promise<ModelResponse | StepOutcome> {
    const { model } = this.#ready.agent;
    if (this.#log.state.attempts >= MAX_ATTEMPTS) {
      return {
        stop: "internal-error",
        detail: `the worker was lost ${MAX_ATTEMPTS} times during this request`,
      };
    }
    const started = await this.#log.own((state, epoch) =>
      state.cancel || this.#signal.aborted
        ? []
        : [
            {
              type: "step.started",
              data: {
                epoch,
                step: state.steps + 1,
                purpose,
                attempt: state.attempts + 1,
                model: model.id,
                reserved,
              },
            },
          ],
    );
    if (!started.inflight) return undefined;
    let partial = "";
    const settled = await settle(
      async (signal) => {
        // The stream, also when nobody watches it. With one provider it is
        // the only way to get the arguments as the model wrote them.
        for await (const event of model.stream(request, signal)) {
          if (event.type === "text" && partial.length < MAX_HELD_CHARS) {
            partial += event.text;
          }
          if (event.type === "done") return checked(event.response);
        }
        throw new GauntletError(
          "unavailable",
          "the stream ended before the response was complete",
        );
      },
      {
        clock: this.#clock,
        timeoutMs: Number.POSITIVE_INFINITY,
        // A request has no side effect to wait for.
        cleanupMs: 0,
        signal: this.#signal,
      },
    );
    if (settled.kind === "value") return settled.value;
    const error =
      settled.kind === "threw"
        ? toGauntletError(settled.error)
        : new GauntletError("cancelled", "the run stopped during the request");
    await this.#log.own((state, epoch) => [
      {
        type: "model.failed",
        data: {
          epoch,
          step: state.steps + 1,
          code: error.code,
          message: errorText(error),
          retryable: error.retryable,
          ...(partial === "" ? {} : { partial: brokenOff(partial) }),
        },
      },
    ]);
    if (settled.kind !== "threw") return undefined;
    if (
      error.retryable &&
      this.#log.state.failures <= this.#ready.modelPauses
    ) {
      return "unavailable";
    }
    return { stop: "model-error", detail: errorText(error) };
  }
}

// The text of a stream that broke off. The last word may be the first half of
// a key, which nothing would know for one, so it goes.
function brokenOff(text: string): string {
  let end = text.length;
  while (end > 0 && !/\s/.test(text[end - 1] as string)) end -= 1;
  return preview(text.slice(0, end), MAX_PARTIAL_CHARS);
}

function isResponse(
  value: ModelResponse | StepOutcome,
): value is ModelResponse {
  return typeof value === "object" && "content" in value;
}

// A client is code from outside this module. Usage that is not a count would
// switch off the limits, and two calls under one id cannot both be answered.
function checked(response: ModelResponse): ModelResponse {
  const refuse = (why: string): never => {
    throw new GauntletError("corrupt", `the response of the model ${why}`);
  };
  const { usage, content, stop } = response;
  const counts = [
    usage.inputTokens,
    usage.outputTokens,
    usage.cachedInputTokens,
  ];
  if (!counts.every((count) => Number.isSafeInteger(count) && count >= 0)) {
    refuse("has a usage that is not a count");
  }
  if (!STOPS.includes(stop)) refuse("has an unknown stop reason");
  const ids = new Set<string>();
  for (const part of content) {
    if (part.type !== "tool-call") continue;
    if (part.id === "") refuse("has a call without an id");
    if (ids.has(part.id)) refuse("has two calls with one id");
    ids.add(part.id);
  }
  return response;
}
