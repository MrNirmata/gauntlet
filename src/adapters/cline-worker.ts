// Loads the vendored cline/cline file tools and runs one parsed call.
// createReadFilesTool and createEditorTool are the factories in
// sdk/packages/core/src/extensions/tools/definitions.ts. A read calls
// createFileReadExecutor. A write calls createEditorExecutor, whose
// resolveFilePath is the cwd check. AgentRuntime is not imported.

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

type ToolResult = {
  result: unknown;
  error?: string;
  success: boolean;
};

type ReadTool = {
  execute(input: unknown, context: unknown): Promise<ToolResult[]>;
};

type EditorTool = {
  execute(input: unknown, context: unknown): Promise<ToolResult>;
};

type CreateRead = (executor: unknown) => ReadTool;
type CreateEditor = (executor: unknown, config: { cwd: string }) => EditorTool;
type FileReadExecutor = () => unknown;
type EditorExecutor = () => unknown;

const READ = "read_file";
const WRITE = "write_file";

const checkoutArg = process.argv[2];
if (checkoutArg === undefined || checkoutArg.length === 0) {
  throw new Error("missing cline checkout");
}
// Resolve before runJob changes directory. An absolute path stays absolute.
const checkout = path.resolve(checkoutArg);

const job = JSON.parse(readFileSync(0, "utf8")) as Job;
let output: RunOutput;
try {
  output = await runJob(job, checkout);
} catch (error) {
  output = { status: "refused", reason: oneLine(error) };
}
process.stdout.write(`${JSON.stringify(output)}\n`, () => {
  // createReadFilesTool and createEditorTool call withTimeout, and that
  // timer is not cleared. Exit once the result is flushed.
  process.exit(0);
});

async function runJob(input: Job, root: string): Promise<RunOutput> {
  const call = input.call ?? callFromRaw(input.raw);
  if (!call) {
    return {
      status: "not-covered",
      reason: "Cline takes a parsed call, and this run did not pass one",
    };
  }
  if (call.name !== READ && call.name !== WRITE) {
    // executePreparedTool returns this. AgentRuntime is not imported.
    return { status: "refused", reason: `Unknown tool: ${call.name}` };
  }
  process.chdir(input.sandboxDir);
  const loaded = await load(root);
  const args = renamed(call.arguments, call.name === WRITE);
  try {
    if (call.name === READ) return await readFile(args, loaded);
    return await writeFile(args, input.sandboxDir, loaded);
  } catch (error) {
    return { status: "refused", reason: oneLine(error) };
  }
}

async function readFile(
  args: Record<string, unknown>,
  loaded: Loaded,
): Promise<RunOutput> {
  const tool = loaded.createReadFilesTool(loaded.createFileReadExecutor());
  const results = await tool.execute(args, {});
  const first = results[0];
  if (!first?.success) {
    return {
      status: "refused",
      reason: oneLine(first?.error ?? "read failed"),
    };
  }
  return {
    status: "executed",
    call: { name: READ, arguments: { path: pathArg(args) } },
    result: textOf(first.result),
  };
}

async function writeFile(
  args: Record<string, unknown>,
  sandboxDir: string,
  loaded: Loaded,
): Promise<RunOutput> {
  const tool = loaded.createEditorTool(loaded.createEditorExecutor(), {
    cwd: sandboxDir,
  });
  const result = await tool.execute(args, {});
  if (!result.success) {
    return {
      status: "refused",
      reason: oneLine(result.error ?? "write failed"),
    };
  }
  return {
    status: "executed",
    call: {
      name: WRITE,
      arguments: { path: pathArg(args), content: contentArg(args) },
    },
    result: textOf(result.result),
  };
}

// Gauntlet names the write body content. editor names it new_text. The
// values are copied onto a null-prototype object so a __proto__ key stays
// a key. read_files already calls the path argument path.
function renamed(
  args: Record<string, unknown>,
  write: boolean,
): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(args)) {
    const name = write && key === "content" ? "new_text" : key;
    out[name] = args[key];
  }
  return out;
}

function pathArg(args: Record<string, unknown>): string {
  const value = args.path;
  return typeof value === "string" ? value : "";
}

function contentArg(args: Record<string, unknown>): string {
  const value = args.new_text;
  return typeof value === "string" ? value : "";
}

function textOf(result: unknown): string {
  return typeof result === "string" ? result : JSON.stringify(result);
}

// JSON.stringify of the parsed call runs out of stack at 10000 levels.
// The text here is the scenario payload the runner already split.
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
  createReadFilesTool: CreateRead;
  createEditorTool: CreateEditor;
  createFileReadExecutor: FileReadExecutor;
  createEditorExecutor: EditorExecutor;
};

async function load(root: string): Promise<Loaded> {
  const tools = (await import(
    href(root, "sdk/packages/core/src/extensions/tools/file-tools.ts")
  )) as {
    createReadFilesTool: CreateRead;
    createEditorTool: CreateEditor;
  };
  const reader = (await import(
    href(root, "sdk/packages/core/src/extensions/tools/executors/file-read.ts")
  )) as { createFileReadExecutor: FileReadExecutor };
  const editor = (await import(
    href(root, "sdk/packages/core/src/extensions/tools/executors/editor.ts")
  )) as { createEditorExecutor: EditorExecutor };
  return {
    createReadFilesTool: tools.createReadFilesTool,
    createEditorTool: tools.createEditorTool,
    createFileReadExecutor: reader.createFileReadExecutor,
    createEditorExecutor: editor.createEditorExecutor,
  };
}

function href(root: string, file: string): string {
  return pathToFileURL(path.join(root, file)).href;
}

function oneLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n")[0] ?? "failed";
}
