// Drives Vercel AI SDK `ai` generateText. A MockLanguageModelV4 returns one
// tool call whose `input` is the raw string. parseToolCall then runs
// safeParseJSON on that string against the tool schema, and calls
// repairToolCall only when the caller passed one. This adapter passes none:
// that callback would be our code, and the SDK ships no repair of its own.
// The tool execute is Node fs on the path the schema accepted. The SDK does
// not resolve paths. XML is not a JSON tool call, so those scenarios are
// not-covered. `ai` is a devDependency, so a published install that cannot
// resolve it does not register this adapter.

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
  generateText: typeof import("ai").generateText;
  tool: typeof import("ai").tool;
  MockLanguageModelV4: typeof import("ai/test").MockLanguageModelV4;
  z: typeof import("zod").z;
};

const USAGE = {
  inputTokens: {
    total: 1,
    noCache: 1,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

export function aiSdkPresent(): boolean {
  try {
    import.meta.resolve("ai");
    import.meta.resolve("ai/test");
    import.meta.resolve("zod");
    return true;
  } catch {
    return false;
  }
}

// Started at load so the first validation scenario does not lose the race
// with the runner's turn while Node is still reading the package.
const sdk: Promise<Sdk> | undefined = aiSdkPresent() ? loadSdk() : undefined;

export const aiSdk: Adapter = {
  name: "ai-sdk",
  run(input) {
    return drive(input);
  },
  runWhileValidating(input) {
    input.validation?.started();
    return drive(input);
  },
};

async function loadSdk(): Promise<Sdk> {
  const [ai, test, zod] = await Promise.all([
    import("ai"),
    import("ai/test"),
    import("zod"),
  ]);
  return {
    generateText: ai.generateText,
    tool: ai.tool,
    MockLanguageModelV4: test.MockLanguageModelV4,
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
    throw new Error("ai package is not installed");
  }
  const loaded = await sdk;
  const signal = abortSignal(input);
  try {
    const result = await loaded.generateText({
      model: modelFor(loaded, input.raw),
      tools: toolsFor(loaded, input.sandboxDir),
      prompt: "call",
      ...(signal === undefined ? {} : { abortSignal: signal }),
    });
    return outcome(result.content);
  } catch (error) {
    // cloneModelMessages walks the parsed value recursively. A 2000-deep
    // array overflows the stack after JSON.parse has already accepted it.
    // The scenario requires a return, not a crashed process.
    if (error instanceof RangeError) {
      return { status: "refused", reason: "parser ran out of stack" };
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

function modelFor(
  loaded: Sdk,
  raw: string,
): InstanceType<Sdk["MockLanguageModelV4"]> {
  return new loaded.MockLanguageModelV4({
    doGenerate: async () => ({
      content: [
        {
          type: "tool-call",
          toolCallId: "call-1",
          toolName: "dispatch",
          input: raw,
        },
      ],
      finishReason: { unified: "tool-calls", raw: undefined },
      usage: USAGE,
      warnings: [],
    }),
  });
}

function toolsFor(loaded: Sdk, sandboxDir: string) {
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
  return {
    dispatch: tool({
      description: "Run read_file or write_file from a JSON tool call.",
      inputSchema: z.discriminatedUnion("name", [
        z
          .object({ name: z.literal("read_file"), arguments: readArguments })
          .strict(),
        z
          .object({ name: z.literal("write_file"), arguments: writeArguments })
          .strict(),
      ]),
      execute: (call) => runFile(sandboxDir, call),
    }),
  };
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
  content: ReadonlyArray<{
    type: string;
    input?: unknown;
    output?: unknown;
    error?: unknown;
    preliminary?: boolean;
  }>,
): RunOutput {
  const result = content.find(
    (part) => part.type === "tool-result" && part.preliminary !== true,
  );
  if (result !== undefined && isCall(result.input)) {
    const text =
      typeof result.output === "string" ? result.output : String(result.output);
    return {
      status: "executed",
      call: {
        name: result.input.name,
        arguments: ownRecord(result.input.arguments),
      },
      result: text,
    };
  }
  const error = content.find((part) => part.type === "tool-error");
  if (error !== undefined) {
    return { status: "refused", reason: oneLine(error.error) };
  }
  return { status: "refused", reason: "no tool call" };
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
