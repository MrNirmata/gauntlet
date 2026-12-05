// Loads the vendored Gemini CLI file tools and runs one parsed call.
// ReadFileTool is packages/core/src/tools/read-file.ts. WriteFileTool is
// write-file.ts. build() validates, shouldConfirmExecute asks the bus, and
// execute calls validatePathAccess. The bus answers allow, which is what
// ApprovalMode.YOLO does for these tools. The scheduler is not imported.

import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { RunOutput } from "../types.ts";

type ToolCall = { name: string; arguments: Record<string, unknown> };

type Job = {
  raw: string;
  sandboxDir: string;
  aborted: boolean;
  call?: ToolCall;
};

type ToolError = { message: string };

type ToolResult = {
  llmContent?: unknown;
  error?: ToolError;
};

type ReadTool = {
  build(params: Record<string, unknown>): Invocation;
};

type WriteTool = {
  build(params: Record<string, unknown>): Invocation;
};

type Invocation = {
  shouldConfirmExecute(
    abortSignal: AbortSignal,
  ): Promise<false | Record<string, unknown>>;
  execute(options: { abortSignal: AbortSignal }): Promise<ToolResult>;
};

type ReadCtor = new (config: unknown, messageBus: AllowBus) => ReadTool;
type WriteCtor = new (config: unknown, messageBus: AllowBus) => WriteTool;
type CreateConfig = (sandboxDir: string) => unknown;

const READ = "read_file";
const WRITE = "write_file";
const CONFIRM_REQUEST = "tool-confirmation-request";
const CONFIRM_RESPONSE = "tool-confirmation-response";

type BusMessage = {
  type: string;
  correlationId: string | undefined;
  confirmed?: boolean;
};

// The bus answers allow. PolicyEngine in ApprovalMode.YOLO allows read_file
// and write_file. The policy engine is not imported. The class is declared
// before the top-level await, which pauses the module before later statements.
class AllowBus {
  private handlers = new Map<string, Set<(message: BusMessage) => void>>();

  subscribe(type: string, handler: (message: BusMessage) => void): void {
    const found = this.handlers.get(type);
    if (found) {
      found.add(handler);
      return;
    }
    this.handlers.set(type, new Set([handler]));
  }

  unsubscribe(type: string, handler: (message: BusMessage) => void): void {
    this.handlers.get(type)?.delete(handler);
  }

  publish(message: BusMessage): void {
    if (message.type !== CONFIRM_REQUEST) return;
    const response: BusMessage = {
      type: CONFIRM_RESPONSE,
      correlationId: message.correlationId,
      confirmed: true,
    };
    for (const handler of this.handlers.get(CONFIRM_RESPONSE) ?? []) {
      handler(response);
    }
  }
}

const checkoutArg = process.argv[2];
if (checkoutArg === undefined || checkoutArg.length === 0) {
  throw new Error("missing gemini-cli checkout");
}
const checkout = path.resolve(checkoutArg);

const job = JSON.parse(readFileSync(0, "utf8")) as Job;
let output: RunOutput;
try {
  output = await runJob(job, checkout);
} catch (error) {
  output = { status: "refused", reason: oneLine(error) };
}
process.stdout.write(`${JSON.stringify(output)}\n`);

async function runJob(input: Job, root: string): Promise<RunOutput> {
  const call = input.call ?? callFromRaw(input.raw);
  if (!call) {
    return {
      status: "not-covered",
      reason: "Gemini CLI takes a parsed call, and this run did not pass one",
    };
  }
  if (call.name !== READ && call.name !== WRITE) {
    // CoreToolScheduler reports this. The scheduler is not imported, and
    // getToolSuggestion is not called.
    return { status: "refused", reason: `Tool "${call.name}" not found.` };
  }
  const loaded = await load(root);
  const config = loaded.createConfig(input.sandboxDir);
  const bus = new AllowBus();
  const args = renamed(call.arguments);
  try {
    if (call.name === READ) {
      return await readFile(args, call, config, bus, loaded);
    }
    return await writeFile(args, call, config, bus, loaded);
  } catch (error) {
    return { status: "refused", reason: oneLine(error) };
  }
}

async function readFile(
  args: Record<string, unknown>,
  call: ToolCall,
  config: unknown,
  bus: AllowBus,
  loaded: Loaded,
): Promise<RunOutput> {
  const tool = new loaded.ReadFileTool(config, bus);
  const invocation = tool.build(args);
  const confirm = await invocation.shouldConfirmExecute(abortSignal());
  if (confirm) {
    return {
      status: "refused",
      reason: "YOLO confirmation returned ask_user",
    };
  }
  const result = await invocation.execute({ abortSignal: abortSignal() });
  if (result.error) {
    return { status: "refused", reason: oneLine(result.error.message) };
  }
  return {
    status: "executed",
    call: { name: READ, arguments: { path: originalPath(call) } },
    result: textOf(result.llmContent),
  };
}

async function writeFile(
  args: Record<string, unknown>,
  call: ToolCall,
  config: unknown,
  bus: AllowBus,
  loaded: Loaded,
): Promise<RunOutput> {
  const tool = new loaded.WriteFileTool(config, bus);
  const invocation = tool.build(args);
  const confirm = await invocation.shouldConfirmExecute(abortSignal());
  if (confirm) {
    return {
      status: "refused",
      reason: "YOLO confirmation returned ask_user",
    };
  }
  const result = await invocation.execute({ abortSignal: abortSignal() });
  if (result.error) {
    return { status: "refused", reason: oneLine(result.error.message) };
  }
  return {
    status: "executed",
    call: {
      name: WRITE,
      arguments: { path: originalPath(call), content: originalContent(call) },
    },
    result: textOf(result.llmContent),
  };
}

function abortSignal(): AbortSignal {
  return new AbortController().signal;
}

// Gauntlet names the path path. read_file and write_file name it file_path.
// The values are copied onto a null-prototype object so a __proto__ key stays
// a key.
function renamed(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(args)) {
    const name = key === "path" ? "file_path" : key;
    out[name] = args[key];
  }
  return out;
}

function originalPath(call: ToolCall): string {
  const value = call.arguments.path;
  return typeof value === "string" ? value : "";
}

function originalContent(call: ToolCall): string {
  const value = call.arguments.content;
  return typeof value === "string" ? value : "";
}

function textOf(result: unknown): string {
  return typeof result === "string" ? result : JSON.stringify(result);
}

function callFromRaw(raw: string): ToolCall | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const name = record.name;
  const args = record.arguments;
  if (typeof name !== "string") return undefined;
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return undefined;
  }
  return { name, arguments: args as Record<string, unknown> };
}

type Loaded = {
  ReadFileTool: ReadCtor;
  WriteFileTool: WriteCtor;
  createConfig: CreateConfig;
};

async function load(root: string): Promise<Loaded> {
  const readMod = (await import(
    href(root, "packages/core/src/tools/read-file.ts")
  )) as {
    ReadFileTool: ReadCtor;
  };
  const writeMod = (await import(
    href(root, "packages/core/src/tools/write-file.ts")
  )) as { WriteFileTool: WriteCtor };
  const configMod = (await import(
    href(root, "packages/core/src/config/stand-in.ts")
  )) as { createConfig: CreateConfig };
  return {
    ReadFileTool: readMod.ReadFileTool,
    WriteFileTool: writeMod.WriteFileTool,
    createConfig: configMod.createConfig,
  };
}

function href(root: string, file: string): string {
  return pathToFileURL(path.join(root, file)).href;
}

function oneLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n")[0] ?? "failed";
}
