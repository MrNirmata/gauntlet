import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { CommandContext, Flag } from "../base/command.ts";
import { GauntletError } from "../base/errors.ts";
import { createLogger, type Logger, type LogLevel } from "../base/log.ts";
import { printableJson } from "../text.ts";
import { loadSetup, stateRoot } from "./config.ts";

export const JSON_FLAG: Flag = {
  name: "json",
  type: "boolean",
  describe: "print one JSON object",
};
export const STATE_FLAG: Flag = {
  name: "state-dir",
  type: "string",
  value: "<dir>",
  describe: "where the journal and the approvals are",
};
export const CONFIG_FLAG: Flag = {
  name: "config",
  type: "string",
  value: "<file>",
  describe: "the configuration of the gateway",
};
export const LEVEL_FLAG: Flag = {
  name: "log-level",
  type: "string",
  choices: ["debug", "info", "warn", "error"],
  describe: "what is logged on stderr, warn by default",
};

export function loggerOf(context: CommandContext): Logger {
  return createLogger({
    level: (context.string("log-level") ?? "warn") as LogLevel,
    clock: context.clock,
    write: (line) => context.stderr(`${line}\n`),
  });
}

export function usage(message: string): GauntletError {
  return new GauntletError("invalid-argument", message);
}

// The state directories a command without --config looks at.
export async function stateDirs(
  context: CommandContext,
): Promise<readonly string[]> {
  const { cwd, env } = context;
  const config = context.string("config");
  const given = context.string("state-dir");
  if (given !== undefined) return [path.resolve(cwd, given)];
  if (config !== undefined) {
    return [(await loadSetup(config, { cwd, env })).stateDir];
  }
  const root = stateRoot(env);
  const names = await readdir(root).catch(() => []);
  return names.sort().map((name) => path.join(root, name));
}

// For a command that reads one journal.
export async function stateDir(context: CommandContext): Promise<string> {
  const dirs = await stateDirs(context);
  const [first] = dirs;
  if (first === undefined) {
    throw new GauntletError(
      "not-found",
      "no gateway has written a journal yet",
    );
  }
  if (dirs.length > 1) {
    throw usage(
      `there is more than one journal. Name one with --state-dir:\n${dirs.join("\n")}`,
    );
  }
  await stat(first).catch(() => {
    throw new GauntletError("not-found", `${first} does not exist`);
  });
  return first;
}

export function printJson(context: CommandContext, value: unknown): void {
  context.stdout(`${printableJson(JSON.stringify(value, null, 2))}\n`);
}
