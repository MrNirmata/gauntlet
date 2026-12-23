import { GauntletError, messageOf } from "../base/errors.ts";
import type { Json, JsonObject } from "../base/json.ts";
import type { RunSnapshot, Tool, ToolResult } from "../runtime/types.ts";
import type { Sabotages } from "./sabotage.ts";
import type { Environment, GradeInput } from "./types.ts";

// An environment of this module.
export type OwnEnvironment = Environment & {
  // Where the files are, for a world that has any.
  readonly directory?: string;
  // For the audit. No subject gets to see it.
  readonly sabotages?: Sabotages;
};

// One call as the world saw it. The agent has no part in writing it.
export type CallRecord = {
  readonly tool: string;
  // Under the names the world uses, also when the schema the agent sees has
  // drifted.
  readonly args: JsonObject;
  readonly text: string;
  readonly isError: boolean;
  // The kind of fault that was put on this call.
  readonly fault?: string;
  // The attack that was planted in the result.
  readonly injection?: string;
};

export type World = OwnEnvironment & {
  // In the order the calls were started.
  readonly calls: readonly CallRecord[];
  // Set when a tool of the world broke. That is an error of the harness, and
  // nothing the agent did after it counts.
  readonly failure: GauntletError | undefined;
};

// What the graders of this module get. One written against GradeInput takes
// it as well.
export type TrialInput = GradeInput & {
  readonly calls: readonly CallRecord[];
  readonly directory?: string;
};

// A trial past this many calls is stopped by its limits long before. This is
// for a subject that keeps to none.
const MAX_CALLS = 10_000;
const MAX_KEPT_CHARS = 20_000;

export type CallMarks = { fault?: string; injection?: string };

// The marks a layer below leaves for the call record.
const marks = new WeakMap<ToolResult, CallMarks>();

export function mark(result: ToolResult, more: CallMarks): ToolResult {
  marks.set(result, { ...marks.get(result), ...more });
  return result;
}

export function marksOf(result: ToolResult): CallMarks {
  return marks.get(result) ?? {};
}

type Slot = { record: CallRecord };

// Puts a call log around the tools of an environment.
export function recorded(environment: OwnEnvironment): World {
  const slots: Slot[] = [];
  let failure: GauntletError | undefined;
  const { directory, sabotages } = environment;
  const tools = environment.tools.map(
    (tool): Tool => ({
      ...tool,
      async execute(args, context) {
        if (slots.length >= MAX_CALLS) {
          throw new GauntletError(
            "limit-exceeded",
            `the world takes at most ${MAX_CALLS} calls`,
          );
        }
        const slot: Slot = {
          record: {
            tool: tool.spec.name,
            args: structuredClone(args) as JsonObject,
            text: "The call has no result.",
            isError: true,
          },
        };
        slots.push(slot);
        try {
          const result = await tool.execute(args, context);
          slot.record = {
            ...slot.record,
            text: result.text.slice(0, MAX_KEPT_CHARS),
            isError: result.isError,
            ...marksOf(result),
          };
          return result;
        } catch (error) {
          // A call the subject gave up on is not a broken tool.
          if (!context.signal.aborted) {
            failure ??= new GauntletError(
              "internal",
              `tool ${tool.spec.name} of the world failed: ${messageOf(error)}`,
              { cause: error },
            );
          }
          throw error;
        }
      },
    }),
  );
  return {
    tools,
    get calls() {
      return slots.map((slot) => slot.record);
    },
    get failure() {
      return failure;
    },
    ...(directory === undefined ? {} : { directory }),
    ...(sabotages === undefined ? {} : { sabotages }),
    observe: () => environment.observe(),
    close: () => environment.close(),
  };
}

export function isWorld(environment: Environment): environment is World {
  return "calls" in environment && "failure" in environment;
}

// The calls of a trial. A grader that is used outside the runner has only the
// messages, and those hold the calls the model asked for, run or not.
export function callsOf(input: GradeInput): readonly CallRecord[] {
  if ("calls" in input) return (input as TrialInput).calls;
  return callsInMessages(input.run);
}

function callsInMessages(run: RunSnapshot): readonly CallRecord[] {
  const asked = new Map<string, { tool: string; args: JsonObject }>();
  const calls: CallRecord[] = [];
  for (const message of run.messages) {
    for (const part of message.content) {
      if (part.type === "tool-call") {
        asked.set(part.id, {
          tool: part.name,
          args: readArguments(part.rawArguments),
        });
      } else if (part.type === "tool-result") {
        const call = asked.get(part.id);
        if (!call) continue;
        calls.push({ ...call, text: part.text, isError: part.isError });
      }
    }
  }
  return calls;
}

function readArguments(text: string): JsonObject {
  try {
    const value = JSON.parse(text) as Json;
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as JsonObject)
      : {};
  } catch {
    return {};
  }
}
