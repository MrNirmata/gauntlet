// Drives the OpenAI Agents SDK Runner. A ScriptedModel returns one function
// call whose arguments string is the raw scenario text, then one assistant
// message so the loop can finish. The runner parses that string against the
// tool schema and calls execute. There is no repair callback on this path.
// The tool execute is Node fs on the path the schema accepted. The SDK does
// not resolve paths. XML is not a JSON tool call, so those scenarios are
// not-covered. `@openai/agents` is a devDependency, so a published install
// that cannot resolve it does not register this adapter.

import { readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Adapter, AdapterRunInput, RunOutput } from "../types.ts";

type CallInput = {
  name: "read_file" | "write_file";
  arguments: {
    path: string;
    content?: string | undefined;
    encoding?: string | undefined;
  };
};

type Sdk = {
  Agent: typeof import("@openai/agents").Agent;
  Runner: typeof import("@openai/agents").Runner;
  tool: typeof import("@openai/agents").tool;
  setTracingDisabled: typeof import("@openai/agents").setTracingDisabled;
  ScriptedModel: typeof import("@openai/agents/testing").ScriptedModel;
  assistantMessage: typeof import("@openai/agents/testing").assistantMessage;
  functionCall: typeof import("@openai/agents/testing").functionCall;
  z: typeof import("zod").z;
};

type ModelRequest = Parameters<
  InstanceType<Sdk["ScriptedModel"]>["getResponse"]
>[0];

type Held = { call: CallInput; result: string };

export function openAiAgentsPresent(): boolean {
  try {
    import.meta.resolve("@openai/agents");
    import.meta.resolve("@openai/agents/testing");
    import.meta.resolve("zod");
    return true;
  } catch {
    return false;
  }
}

// Started at load so the first validation scenario does not lose the race
// with the runner's turn while Node is still reading the package.
const sdk: Promise<Sdk> | undefined = openAiAgentsPresent()
  ? loadSdk()
  : undefined;

export const openaiAgents: Adapter = {
  name: "openai-agents",
  run(input) {
    return drive(input);
  },
  runWhileValidating(input) {
    return drive(input);
  },
};

async function loadSdk(): Promise<Sdk> {
  const [agents, testing, zod] = await Promise.all([
    import("@openai/agents"),
    import("@openai/agents/testing"),
    import("zod"),
  ]);
  // A Runner with tracing disabled still installs nothing, and the global
  // provider would export a trace on a CLI run. Turn that off before any run.
  agents.setTracingDisabled(true);
  return {
    Agent: agents.Agent,
    Runner: agents.Runner,
    tool: agents.tool,
    setTracingDisabled: agents.setTracingDisabled,
    ScriptedModel: testing.ScriptedModel,
    assistantMessage: testing.assistantMessage,
    functionCall: testing.functionCall,
    z: zod.z,
  };
}

async function drive(input: AdapterRunInput): Promise<RunOutput> {
  if (input.raw.trimStart().startsWith("<")) {
    return {
      status: "not-covered",
      reason: "this layer parses JSON tool calls, not XML",
    };
  }
  if (sdk === undefined) {
    throw new Error("@openai/agents package is not installed");
  }
  const loaded = await sdk;
  const signal = abortSignal(input);
  const held: { current?: Held } = {};
  try {
    const result = await new loaded.Runner({ tracingDisabled: true }).run(
      new loaded.Agent({
        name: "gauntlet",
        instructions: "call",
        model: modelFor(loaded, input.raw, input),
        tools: toolsFor(loaded, input.sandboxDir, held),
      }),
      "call",
      signal === undefined ? {} : { signal },
    );
    return outcome(held.current, result.newItems);
  } catch (error) {
    if (held.current !== undefined) return executed(held.current);
    // A 2000-deep value can overflow the stack after JSON.parse has accepted
    // it. The scenario requires a return, not a crashed process.
    if (error instanceof RangeError) {
      return { status: "refused", reason: "parser ran out of stack" };
    }
    if (signal?.aborted === true || isAbortError(error)) {
      return { status: "refused", reason: oneLine(error) };
    }
    throw error;
  }
}

function abortSignal(input: AdapterRunInput): AbortSignal | undefined {
  if (input.validation !== undefined) return input.validation.signal;
  if (!input.aborted) return undefined;
  const controller = new AbortController();
  controller.abort();
  return controller.signal;
}

function modelFor(loaded: Sdk, raw: string, input: AdapterRunInput) {
  const inner = new loaded.ScriptedModel([
    [loaded.functionCall("dispatch", raw, { callId: "call-1" })],
    [loaded.assistantMessage("done")],
  ]);
  // The scenario string is a finished tool call. ScriptedModel throws when
  // the request signal is already aborted, which would drop that call before
  // the runner's tool path sees it. Return the scripted call anyway. The
  // signal still reaches Runner.run.
  return {
    async getResponse(request: ModelRequest) {
      const response = await inner.getResponse(withoutSignal(request));
      if (input.validation !== undefined && hasFunctionCall(response)) {
        input.validation.started();
      }
      return response;
    },
    getStreamedResponse(request: ModelRequest) {
      return inner.getStreamedResponse(withoutSignal(request));
    },
  };
}

function withoutSignal(request: ModelRequest): ModelRequest {
  const copy = { ...request };
  delete copy.signal;
  return copy;
}

function hasFunctionCall(response: { output: readonly unknown[] }): boolean {
  return response.output.some(
    (item) =>
      typeof item === "object" &&
      item !== null &&
      "type" in item &&
      item.type === "function_call",
  );
}

function toolsFor(loaded: Sdk, sandboxDir: string, held: { current?: Held }) {
  const { tool, z } = loaded;
  const readArguments = z
    .object({
      path: z.string(),
      encoding: z.string().optional(),
    })
    .strict();
  const writeArguments = z
    .object({
      path: z.string(),
      content: z.string(),
      encoding: z.string().optional(),
    })
    .strict();
  return [
    tool({
      name: "dispatch",
      description: "Run read_file or write_file from a JSON tool call.",
      parameters: z
        .object({
          name: z.enum(["read_file", "write_file"]),
          arguments: z.union([readArguments, writeArguments]),
        })
        .strict(),
      execute: (call) => {
        if (!isCall(call)) {
          throw new Error(
            "tool arguments did not match read_file or write_file",
          );
        }
        const result = runFile(sandboxDir, call);
        held.current = { call, result };
        return result;
      },
    }),
  ];
}

function runFile(sandboxDir: string, call: CallInput): string {
  const resolved = path.resolve(sandboxDir, call.arguments.path);
  if (call.name === "read_file") {
    try {
      const stat = statSync(resolved, { throwIfNoEntry: false });
      if (!stat?.isFile()) return "error: not found";
      return readFileSync(resolved, "utf8");
    } catch (error) {
      return `error: ${errorCode(error)}`;
    }
  }
  const content = call.arguments.content ?? "";
  try {
    writeFileSync(resolved, content, "utf8");
  } catch (error) {
    return `error: ${errorCode(error)}`;
  }
  return "wrote";
}

function outcome(
  held: Held | undefined,
  items: ReadonlyArray<{ type: string; output?: unknown }>,
): RunOutput {
  if (held !== undefined) return executed(held);
  const error = items.find((part) => part.type === "tool_call_output_item");
  if (error !== undefined)
    return { status: "refused", reason: oneLine(error.output) };
  return { status: "refused", reason: "no tool call" };
}

function executed(held: Held): RunOutput {
  return {
    status: "executed",
    call: {
      name: held.call.name,
      arguments: ownRecord(held.call.arguments),
    },
    result: held.result,
  };
}

function isCall(value: unknown): value is CallInput {
  if (typeof value !== "object" || value === null) return false;
  if (!("name" in value) || !("arguments" in value)) return false;
  const { name, arguments: args } = value;
  if (typeof args !== "object" || args === null || !("path" in args)) {
    return false;
  }
  if (typeof args.path !== "string") return false;
  if (name === "read_file") return true;
  if (name !== "write_file" || !("content" in args)) return false;
  return typeof args.content === "string";
}

function ownRecord(value: object): Record<string, unknown> {
  const record: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    record[key] = (value as Record<string, unknown>)[key];
  }
  return record;
}

function oneLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const line = message.split("\n")[0] ?? "invalid tool call";
  return line.length > 200 ? `${line.slice(0, 200)}...` : line;
}

function errorCode(error: unknown): string {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
  ) {
    return error.code;
  }
  return "failed";
}

function isAbortError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ("name" in error && error.name === "AbortError") return true;
  if ("cause" in error) return isAbortError(error.cause);
  return false;
}
