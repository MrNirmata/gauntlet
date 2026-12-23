import { VirtualClock } from "../../src/base/clock.ts";
import { isGauntletError } from "../../src/base/errors.ts";
import type { JsonObject } from "../../src/base/json.ts";
import { silentLogger } from "../../src/base/log.ts";
import type { Journal, JournalRecord } from "../../src/journal/index.ts";
import { memoryJournal } from "../../src/journal/index.ts";
import {
  type Message,
  type ScriptedCall,
  ScriptedModel,
  type ScriptedReply,
  type ToolResultPart,
} from "../../src/models/index.ts";
import type { Decision, ToolEffect } from "../../src/policy/types.ts";
import type { DataOf } from "../../src/runtime/events.ts";
import {
  type Agent,
  type Authorize,
  createRuntime,
  type InDoubt,
  type RunEventType,
  type RuntimeOptions,
  type Tool,
  type ToolContext,
  type ToolResult,
} from "../../src/runtime/index.ts";

export const START = Date.UTC(2026, 0, 5, 9);

export const NO_LIMITS = {
  maxSteps: 50,
  maxToolCalls: 100,
  maxInputTokens: Number.POSITIVE_INFINITY,
  maxOutputTokens: Number.POSITIVE_INFINITY,
  maxCostUsd: Number.POSITIVE_INFINITY,
  maxWallMs: Number.POSITIVE_INFINITY,
};

export const allow = (more: Partial<Decision> = {}): Decision => ({
  effect: "allow",
  reason: "test",
  obligations: [],
  matched: [],
  policy: "test",
  ...more,
});
export const allowAll: Authorize = () => allow();

export const ok = (text: string, more: Partial<ToolResult> = {}) => ({
  text,
  isError: false,
  ...more,
});

export type ToolOptions = {
  readonly effect?: ToolEffect;
  readonly inDoubt?: InDoubt;
  readonly timeoutMs?: number;
  readonly schema?: JsonObject;
  readonly reconcile?: NonNullable<Tool["reconcile"]>;
};

export function makeTool(
  name: string,
  execute: (
    args: JsonObject,
    context: ToolContext,
  ) => ToolResult | Promise<ToolResult>,
  options: ToolOptions = {},
): Tool {
  return {
    spec: {
      name,
      description: name,
      inputSchema: options.schema ?? { type: "object" },
    },
    effect: options.effect ?? "read",
    inDoubt: options.inDoubt ?? "retry",
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
    execute: async (args, context) => execute(args, context),
    ...(options.reconcile ? { reconcile: options.reconcile } : {}),
  };
}

// Answers by the step the request is for. A script that counts its calls
// would be one reply ahead after a crash.
export function byStep(replies: readonly ScriptedReply[]): ScriptedModel {
  return new ScriptedModel((request) => {
    const step = request.metadata?.step as number;
    const reply = replies[step - 1] ?? { text: "done" };
    return {
      ...reply,
      ...(reply.calls
        ? {
            calls: reply.calls.map((call, index) => ({
              id: `c${step}_${index + 1}`,
              ...call,
            })),
          }
        : {}),
    };
  });
}

export const calls = (...items: ScriptedCall[]): ScriptedReply => ({
  calls: items,
});

export function makeAgent(
  replies: readonly ScriptedReply[],
  tools: readonly Tool[],
  more: Partial<Agent> = {},
): Agent {
  return {
    name: "tester",
    system: "You are a test.",
    model: byStep(replies),
    tools,
    limits: NO_LIMITS,
    authorize: allowAll,
    ...more,
  };
}

export function world(options: Partial<RuntimeOptions> = {}) {
  const clock = (options.clock as VirtualClock) ?? new VirtualClock(START);
  const journal = options.journal ?? memoryJournal({ clock });
  const runtime = createRuntime({
    clock,
    logger: silentLogger,
    ...options,
    journal,
  });
  return { clock, journal, runtime };
}

export async function recordsOf(
  journal: Journal,
  runId: string,
): Promise<JournalRecord[]> {
  const records: JournalRecord[] = [];
  for await (const record of journal.read({ stream: `run:${runId}` })) {
    records.push(record);
  }
  return records;
}

export async function dataOf<T extends RunEventType>(
  journal: Journal,
  runId: string,
  type: T,
): Promise<DataOf<T>[]> {
  const records = await recordsOf(journal, runId);
  return records
    .filter((record) => record.type === type)
    .map((record) => record.data as DataOf<T>);
}

export function resultsOf(run: {
  readonly messages: readonly Message[];
}): ToolResultPart[] {
  return run.messages.flatMap((message) =>
    message.role === "user"
      ? message.content.filter((part) => part.type === "tool-result")
      : [],
  );
}

export async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "resolved";
  } catch (error) {
    if (isGauntletError(error)) return error.code;
    throw error;
  }
}

// Moves time until the promise settles.
export async function within<T>(
  clock: VirtualClock,
  promise: Promise<T>,
  stepMs = 1000,
  steps = 500,
): Promise<T> {
  let settled = false;
  const done = promise.finally(() => {
    settled = true;
  });
  done.catch(() => {});
  for (let count = 0; count < steps && !settled; count += 1) {
    await clock.advance(stepMs);
  }
  if (!settled) throw new Error("it did not settle in the time it had");
  return done;
}
