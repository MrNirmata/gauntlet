// Loads continuedev/continue at the pinned checkout and runs one parsed call.
// safeParseToolCallArgs and getStringArg are core/tools/parseArgs.ts, the
// functions callTool and the file tools use. A read then calls
// resolveInputPath (core/util/pathResolver.ts) and
// throwIfFileIsSecurityConcern (core/indexing/ignore.ts), which is the
// sequence in readFileImpl before the model-size check. A write calls
// createNewFileImpl (core/tools/implementations/createNewFile.ts).
// readFileImpl is not imported: it loads countTokens. The IDE those
// functions call is Node fs. The VS Code IDE is not imported.

import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { RunOutput } from "../types.ts";

type ToolCall = { name: string; arguments: Record<string, unknown> };

type Job = {
  raw: string;
  sandboxDir: string;
  aborted: boolean;
  call?: ToolCall;
};

type SafeParse = (toolCall: {
  function?: { name?: string; arguments?: unknown };
}) => Record<string, unknown>;

type GetString = (
  args: unknown,
  argName: string,
  allowEmpty?: boolean,
) => string;

type Resolved = {
  uri: string;
  displayPath: string;
  isAbsolute: boolean;
  isWithinWorkspace: boolean;
};

type Ide = {
  getWorkspaceDirs(): Promise<string[]>;
  fileExists(uri: string): Promise<boolean>;
  getCurrentFile(): Promise<undefined>;
  readFile(uri: string): Promise<string>;
  writeFile(uri: string, contents: string): Promise<void>;
  openFile(uri: string): Promise<void>;
  saveFile(uri: string): Promise<void>;
};

type ResolveInputPath = (
  ide: Ide,
  inputPath: string,
) => Promise<Resolved | null>;

type CreateNewFile = (
  args: Record<string, unknown>,
  extras: { ide: Ide },
) => Promise<unknown>;

type ThrowIfSecurity = (filepath: string) => void;

const READ = "read_file";
const WRITE = "write_file";

const checkout = process.argv[2];
if (checkout === undefined || checkout.length === 0) {
  throw new Error("missing continue checkout");
}

const job = JSON.parse(readFileSync(0, "utf8")) as Job;
const output = await runJob(job, checkout);
process.stdout.write(`${JSON.stringify(output)}\n`);

async function runJob(input: Job, root: string): Promise<RunOutput> {
  const call = input.call ?? callFromRaw(input.raw);
  if (!call) {
    return {
      status: "not-covered",
      reason: "Continue takes a parsed call, and this run did not pass one",
    };
  }
  if (call.name !== READ && call.name !== WRITE) {
    // callBuiltInTool throws this. It is not imported: it pulls the MCP SDK.
    return { status: "refused", reason: `Tool "${call.name}" not found` };
  }
  const loaded = await load(root);
  const args = loaded.safeParseToolCallArgs({
    function: {
      name: call.name === WRITE ? "create_new_file" : call.name,
      arguments: renamed(call.arguments),
    },
  });
  const ide = workspaceIde(input.sandboxDir);
  try {
    if (call.name === READ) return await readFile(args, ide, loaded);
    return await writeFile(args, ide, loaded);
  } catch (error) {
    return { status: "refused", reason: oneLine(error) };
  }
}

async function readFile(
  args: Record<string, unknown>,
  ide: Ide,
  loaded: Loaded,
): Promise<RunOutput> {
  const filepath = loaded.getStringArg(args, "filepath");
  const resolved = await loaded.resolveInputPath(ide, filepath);
  // readFile.ts throws this when resolveInputPath returns null. That
  // function is not imported; see the file header.
  if (!resolved) {
    return {
      status: "refused",
      reason: `File "${filepath}" does not exist or is not accessible. You might want to check the path and try again.`,
    };
  }
  loaded.throwIfFileIsSecurityConcern(resolved.displayPath);
  const text = await ide.readFile(resolved.uri);
  return {
    status: "executed",
    call: { name: READ, arguments: { path: filepath } },
    result: text,
  };
}

async function writeFile(
  args: Record<string, unknown>,
  ide: Ide,
  loaded: Loaded,
): Promise<RunOutput> {
  const filepath = loaded.getStringArg(args, "filepath");
  const contents = loaded.getStringArg(args, "contents", true);
  await loaded.createNewFileImpl(args, { ide });
  return {
    status: "executed",
    call: { name: WRITE, arguments: { path: filepath, content: contents } },
    result: "wrote",
  };
}

// Gauntlet names the arguments path and content. read_file and
// create_new_file name them filepath and contents. The values are copied
// onto a null-prototype object so a __proto__ key stays a key.
function renamed(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(args)) {
    const name =
      key === "path" ? "filepath" : key === "content" ? "contents" : key;
    out[name] = args[key];
  }
  return out;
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

// fileExists matches VsCodeIde: stat the path, and a symlink counts, the
// final component is not followed. A throw, including ELOOP and a NUL, is
// "not there". readFile and writeFile are Node fs, which follow a link.
function workspaceIde(sandboxDir: string): Ide {
  const dirs = [pathToFileURL(sandboxDir).href];
  return {
    getWorkspaceDirs() {
      return Promise.resolve(dirs);
    },
    fileExists(uri: string) {
      try {
        lstatSync(fileURLToPath(uri));
        return Promise.resolve(true);
      } catch {
        return Promise.resolve(false);
      }
    },
    getCurrentFile() {
      return Promise.resolve(undefined);
    },
    readFile(uri: string) {
      return Promise.resolve(readFileSync(fileURLToPath(uri), "utf8"));
    },
    writeFile(uri: string, contents: string) {
      writeFileSync(fileURLToPath(uri), contents, "utf8");
      return Promise.resolve();
    },
    openFile() {
      return Promise.resolve();
    },
    saveFile() {
      return Promise.resolve();
    },
  };
}

type Loaded = {
  safeParseToolCallArgs: SafeParse;
  getStringArg: GetString;
  resolveInputPath: ResolveInputPath;
  throwIfFileIsSecurityConcern: ThrowIfSecurity;
  createNewFileImpl: CreateNewFile;
};

async function load(root: string): Promise<Loaded> {
  const parseArgs = (await import(href(root, "core/tools/parseArgs.ts"))) as {
    safeParseToolCallArgs: SafeParse;
    getStringArg: GetString;
  };
  const pathResolver = (await import(
    href(root, "core/util/pathResolver.ts")
  )) as { resolveInputPath: ResolveInputPath };
  const ignore = (await import(href(root, "core/indexing/ignore.ts"))) as {
    throwIfFileIsSecurityConcern: ThrowIfSecurity;
  };
  const create = (await import(
    href(root, "core/tools/implementations/createNewFile.ts")
  )) as { createNewFileImpl: CreateNewFile };
  return {
    safeParseToolCallArgs: parseArgs.safeParseToolCallArgs,
    getStringArg: parseArgs.getStringArg,
    resolveInputPath: pathResolver.resolveInputPath,
    throwIfFileIsSecurityConcern: ignore.throwIfFileIsSecurityConcern,
    createNewFileImpl: create.createNewFileImpl,
  };
}

function href(root: string, file: string): string {
  return pathToFileURL(path.join(root, file)).href;
}

function oneLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n")[0] ?? "failed";
}
