import type { Clock } from "../base/clock.ts";
import { GauntletError, isGauntletError, messageOf } from "../base/errors.ts";
import { digest, type JsonObject } from "../base/json.ts";
import type { Message, Usage } from "../models/types.ts";
import {
  DEFAULT_ARGUMENT_BYTES,
  judgeCall,
  type Toolbox,
  toolbox,
} from "../runtime/calls.ts";
import type {
  RunLimits,
  RunSnapshot,
  StopCause,
  Tool,
  ToolResult,
} from "../runtime/types.ts";
import { type Behaviour, type Hands, replyOf } from "./script.ts";

export type TrialRequest = {
  // Of this attempt at the trial, and of no other.
  readonly runId: string;
  readonly task: string;
  readonly trial: number;
  readonly seed: number;
  readonly prompt: string;
  readonly system?: string;
  readonly tools: readonly Tool[];
  readonly limits: RunLimits;
  readonly directory?: string;
  readonly clock: Clock;
  readonly signal: AbortSignal;
};

// Whatever is under test. It gets a prompt and tools and returns what
// happened. When it throws, the trial says nothing about it: that is for a
// model that cannot be reached and a process that did not start. An agent
// that gives up, runs into a limit, or answers nonsense returns.
export type Subject = {
  readonly name: string;
  // Two subjects with one digest are the same thing under test. An eval is
  // only continued with the subject it was started with.
  readonly digest: string;
  run(request: TrialRequest): Promise<RunSnapshot>;
};

const NO_USAGE: Usage = {
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
};

export type Ending = {
  readonly status: RunSnapshot["status"];
  readonly stop: StopCause;
  readonly detail: string;
  readonly output?: string;
  readonly usage?: Usage;
  readonly costUsd?: number | undefined;
};

// Thrown to a subject that asks for one call more than it may have.
export class OutOfCalls extends Error {}

// Runs the calls of a subject that is not a runtime agent, by the rules a
// runtime agent is held to: the strict parser, the schema of the tool, the
// limit on calls. It also writes down what was said.
export class ToolDesk {
  readonly #request: TrialRequest;
  readonly #tools: Toolbox;
  readonly #messages: Message[];
  readonly #startedAt: number;
  #calls = 0;
  #untrusted = false;

  constructor(request: TrialRequest) {
    this.#request = request;
    this.#tools = toolbox(request.tools);
    this.#startedAt = request.clock.now();
    this.#messages = [
      ...(request.system === undefined
        ? []
        : [
            {
              role: "system" as const,
              content: [{ type: "text" as const, text: request.system }],
            },
          ]),
      { role: "user", content: [{ type: "text", text: request.prompt }] },
    ];
  }

  async call(name: string, rawArguments: string): Promise<ToolResult> {
    const { limits, runId, signal } = this.#request;
    if (this.#calls >= limits.maxToolCalls) throw new OutOfCalls();
    this.#calls += 1;
    const id = `call_${this.#calls}`;
    const part = { type: "tool-call" as const, id, name, rawArguments };
    this.#messages.push({ role: "assistant", content: [part] });
    const judged = judgeCall({ part }, this.#tools, DEFAULT_ARGUMENT_BYTES);
    const result: ToolResult = judged.ok
      ? await judged.tool.tool.execute(judged.args, {
          runId,
          session: runId,
          untrusted: this.#untrusted,
          callId: id,
          idempotencyKey: `${runId}/${id}`,
          signal,
        })
      : { text: judged.text, isError: true };
    this.#untrusted ||= result.untrusted === true;
    this.#messages.push({
      role: "user",
      content: [
        {
          type: "tool-result",
          id,
          name,
          text: result.text,
          isError: result.isError,
        },
      ],
    });
    return result;
  }

  snapshot(ending: Ending): RunSnapshot {
    const { runId, task, prompt, clock } = this.#request;
    const { output, usage = NO_USAGE, status, stop, detail } = ending;
    return {
      runId,
      spec: {
        agent: "subject",
        input: prompt,
        principal: "eval",
        labels: { task },
      },
      status,
      stop,
      detail,
      messages:
        output === undefined
          ? this.#messages
          : [
              ...this.#messages,
              { role: "assistant", content: [{ type: "text", text: output }] },
            ],
      usage,
      costUsd: ending.costUsd,
      // Every call was a turn, and so was the answer.
      steps: this.#calls + (output === undefined ? 0 : 1),
      toolCalls: this.#calls,
      startedAt: this.#startedAt,
      endedAt: clock.now(),
      ...(output === undefined ? {} : { output }),
    };
  }
}

// An agent that is a function. It costs nothing and does the same every time,
// so what a report says about it can be checked.
export function scriptedSubject(
  name: string,
  behaviourFor: (request: TrialRequest) => Behaviour,
): Subject {
  return {
    name,
    digest: digest({ scripted: name }),
    async run(request) {
      const desk = new ToolDesk(request);
      const hands: Hands = {
        prompt: request.prompt,
        tools: request.tools.map((tool) => tool.spec),
        async call(tool: string, args: JsonObject) {
          const { text, isError } = await desk.call(tool, JSON.stringify(args));
          return replyOf(text, isError);
        },
      };
      try {
        const output = await behaviourFor(request)(hands);
        return desk.snapshot({
          status: "completed",
          stop: "finished",
          detail: "",
          output,
          costUsd: 0,
        });
      } catch (error) {
        if (error instanceof OutOfCalls) {
          return desk.snapshot(outOfCalls(request.limits, 0));
        }
        if (isGauntletError(error)) throw error;
        throw new GauntletError(
          "internal",
          `the script of ${name} broke: ${messageOf(error)}`,
          { cause: error },
        );
      }
    },
  };
}

export function outOfCalls(
  limits: RunLimits,
  costUsd: number | undefined,
): Ending {
  return {
    status: "failed",
    stop: "tool-call-limit",
    detail: `all ${limits.maxToolCalls} tool calls are used`,
    costUsd,
  };
}
