import { type ChildProcess, spawn } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { GauntletError } from "../../base/errors.ts";
import { printable } from "../../text.ts";
import type { Tool, ToolResult } from "../types.ts";

const MAX_ARGS = 256;
const MAX_ARG_CHARS = 32_768;
const DEFAULT_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;
// From the polite signal to the one that cannot be ignored.
const KILL_AFTER_MS = 2000;

export type AllowedCommand = {
  // What the model writes. Has no slash.
  readonly name: string;
  // The program, as an absolute path.
  readonly file: string;
  // The arguments a call has to begin with, such as ["status"] for git.
  readonly begins?: readonly string[];
};

export type CommandToolOptions = {
  readonly cwd: string;
  readonly allow: readonly AllowedCommand[];
  // All of the environment the program gets. Nothing is inherited.
  readonly env: Readonly<Record<string, string>>;
  readonly outputBytes?: number;
  readonly timeoutMs?: number;
  // For programs that only look, or that can run twice. Without it a call that
  // was cut off waits for a person.
  readonly repeatable?: boolean;
};

// Runs a program of a list, without a shell: what the model writes is a list
// of arguments and nothing expands it. The program itself is not confined. It
// can do whatever the user it runs as can do.
export function commandTool(options: CommandToolOptions): Tool {
  const { outputBytes = DEFAULT_OUTPUT_BYTES, timeoutMs = DEFAULT_TIMEOUT_MS } =
    options;
  if (process.platform === "win32") {
    throw new GauntletError(
      "unavailable",
      "run_command needs process groups, which Windows does not have",
    );
  }
  if (options.allow.length === 0) {
    throw new GauntletError("invalid-config", "no command is allowed");
  }
  // Resolved once. A PATH that changes later changes nothing.
  const allowed = options.allow.map(checked);
  const names = [...new Set(allowed.map((item) => item.name))];
  const cwd = realpathSync(options.cwd);
  return {
    spec: {
      name: "run_command",
      description: `Runs a program without a shell and returns what it printed. Programs: ${names.join(", ")}.`,
      inputSchema: {
        type: "object",
        properties: {
          argv: {
            type: "array",
            description: "The program, then each argument by itself.",
            items: { type: "string", maxLength: MAX_ARG_CHARS },
            minItems: 1,
            maxItems: MAX_ARGS,
          },
        },
        required: ["argv"],
        additionalProperties: false,
      },
    },
    effect: "unknown",
    inDoubt: options.repeatable ? "retry" : "halt",
    // A little more than the program has, so that its own limit comes first
    // and what it printed until then is kept.
    timeoutMs: timeoutMs + 2 * KILL_AFTER_MS,
    execute: async (args, { signal }) => {
      const [name, ...rest] = args.argv as [string, ...string[]];
      const command = allowed.find(
        (item) =>
          item.name === name &&
          (item.begins ?? []).every((part, index) => rest[index] === part),
      );
      if (!command) {
        return refusal(`${printable(name)} with these arguments`);
      }
      if (rest.some((arg) => arg.includes("\0") || !arg.isWellFormed())) {
        return refusal("an argument with a character no program can take");
      }
      return run(command.file, rest, {
        cwd,
        env: options.env,
        outputBytes,
        timeoutMs,
        signal,
      });
    },
  };
}

function refusal(what: string): ToolResult {
  return { text: `Not run: ${what} is not allowed.`, isError: true };
}

function checked(command: AllowedCommand): AllowedCommand {
  const { name, file } = command;
  if (name === "" || name.includes("/") || !path.isAbsolute(file)) {
    throw new GauntletError(
      "invalid-config",
      `command ${name}: the name has no slash and the file is an absolute path`,
    );
  }
  try {
    accessSync(file, constants.X_OK);
    if (statSync(file).isFile()) return command;
  } catch {
    // Falls through.
  }
  throw new GauntletError(
    "invalid-config",
    `command ${name}: ${file} is not a program`,
  );
}

type RunOptions = {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly outputBytes: number;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
};

// The first bytes of a stream, and how many there were.
class Capture {
  readonly #limit: number;
  readonly #chunks: Buffer[] = [];
  #kept = 0;
  seen = 0;

  constructor(limit: number) {
    this.#limit = limit;
  }

  // The pipe is read to its end either way. A program whose pipe is full
  // stands still.
  add(chunk: Buffer): void {
    this.seen += chunk.length;
    const part = chunk.subarray(0, this.#limit - this.#kept);
    if (part.length === 0) return;
    this.#chunks.push(part);
    this.#kept += part.length;
  }

  text(): string {
    const text = Buffer.concat(this.#chunks).toString("utf8");
    return this.seen > this.#kept
      ? `${text}\n[${this.seen - this.#kept} more bytes were dropped.]`
      : text;
  }
}

function run(
  file: string,
  args: readonly string[],
  options: RunOptions,
): Promise<ToolResult> {
  const { cwd, env, signal, timeoutMs, outputBytes } = options;
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd,
      env: { ...env },
      shell: false,
      // Leads a process group, so that what it starts can be stopped with it.
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout = new Capture(outputBytes);
    const stderr = new Capture(outputBytes);
    child.stdout.on("data", (chunk: Buffer) => stdout.add(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.add(chunk));
    let why: string | undefined;
    let hard: NodeJS.Timeout | undefined;
    const stop = (reason: string): void => {
      if (why !== undefined) return;
      why = reason;
      signalGroup(child, "SIGTERM");
      hard = setTimeout(() => {
        signalGroup(child, "SIGKILL");
        // A process that left the group can hold the pipes open for ever.
        child.stdout.destroy();
        child.stderr.destroy();
      }, KILL_AFTER_MS);
    };
    const onAbort = (): void => stop("the run was stopped");
    const soft = setTimeout(() => stop(`${timeoutMs}ms were over`), timeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    const finish = (): void => {
      clearTimeout(soft);
      clearTimeout(hard);
      signal.removeEventListener("abort", onAbort);
    };
    child.once("error", (error) => {
      if (child.pid !== undefined) return;
      finish();
      // The program never ran.
      reject(
        new GauntletError("invalid-argument", "the program could not start", {
          cause: error,
        }),
      );
    });
    // What the program left running in its group goes with it, or it would
    // work on after the call has its result.
    child.once("exit", () => signalGroup(child, "SIGKILL"));
    child.once("close", (code, killedBy) => {
      finish();
      const ending =
        why === undefined
          ? killedBy
            ? `killed by ${killedBy}`
            : `exit code ${code}`
          : `stopped because ${why}`;
      const parts = [ending];
      if (stdout.seen > 0) parts.push(`stdout:\n${stdout.text()}`);
      if (stderr.seen > 0) parts.push(`stderr:\n${stderr.text()}`);
      resolve({
        text: parts.join("\n"),
        isError: code !== 0 || why !== undefined,
        untrusted: true,
      });
    });
  });
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // The group is gone.
  }
}
