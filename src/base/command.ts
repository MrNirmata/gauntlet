import { printable } from "../text.ts";
import { type Clock, systemClock } from "./clock.ts";
import { GauntletError, isGauntletError, messageOf } from "./errors.ts";

// Exit codes, the same for every command: 0 the answer is yes, 1 the answer
// is no, 2 the question was wrong or could not be asked. CI can gate on 1 and
// page someone on 2.
export const EXIT = { ok: 0, failed: 1, usage: 2 } as const;

export type FlagType = "string" | "number" | "boolean" | "list";

export type Flag = {
  readonly name: string;
  readonly type: FlagType;
  readonly describe: string;
  // What the help shows for the value, such as <file>.
  readonly value?: string;
  readonly required?: boolean;
  readonly choices?: readonly string[];
};

export type Positional = {
  readonly name: string;
  readonly describe: string;
  readonly required?: boolean;
  readonly rest?: boolean;
};

export type CommandContext = {
  readonly positionals: readonly string[];
  // What follows a bare --. A command line to run goes there, so its own
  // flags are not read as ours.
  readonly rest: readonly string[];
  string(name: string): string | undefined;
  number(name: string): number | undefined;
  boolean(name: string): boolean;
  list(name: string): readonly string[];
  stdout(text: string): void;
  stderr(text: string): void;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly signal: AbortSignal;
  readonly clock: Clock;
};

export type Command = {
  // ["journal", "verify"] is `gauntlet journal verify`.
  readonly path: readonly string[];
  readonly summary: string;
  readonly detail?: string;
  readonly positionals?: readonly Positional[];
  readonly flags?: readonly Flag[];
  readonly examples?: readonly string[];
  run(context: CommandContext): Promise<number>;
};

export type CommandIo = {
  stdout(text: string): void;
  stderr(text: string): void;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly signal: AbortSignal;
  readonly clock?: Clock;
};

type Value = string | number | boolean | string[];

export function parseArgs(
  command: Command,
  args: readonly string[],
): { flags: Map<string, Value>; positionals: string[]; rest: string[] } {
  const known = new Map((command.flags ?? []).map((flag) => [flag.name, flag]));
  const flags = new Map<string, Value>();
  const positionals: string[] = [];
  let rest: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (arg === "--") {
      rest = args.slice(index + 1);
      break;
    }
    if (!arg.startsWith("--")) {
      // "-" is standard input by custom, and -5 is a number.
      if (/^-[^\d.]/.test(arg)) throw usage(`unknown option ${arg}`);
      positionals.push(arg);
      continue;
    }
    const equals = arg.indexOf("=");
    const name = arg.slice(2, equals === -1 ? undefined : equals);
    const flag = known.get(name);
    if (!flag) throw usage(`unknown option --${name}`);
    if (flag.type === "boolean") {
      if (equals !== -1) throw usage(`--${name} takes no value`);
      flags.set(name, true);
      continue;
    }
    let text: string | undefined;
    if (equals !== -1) {
      text = arg.slice(equals + 1);
    } else {
      index += 1;
      text = args[index];
      if (text === undefined || text === "--" || text.startsWith("--")) {
        throw usage(`--${name} needs a value`);
      }
    }
    const values = flag.type === "list" ? text.split(",") : [text];
    for (const value of values) {
      // --tag= from an unset shell variable is a list of one empty name.
      if (flag.type === "list" && value === "") {
        throw usage(`--${name} has an empty item`);
      }
      if (flag.choices && !flag.choices.includes(value)) {
        throw usage(`--${name} is one of ${flag.choices.join(", ")}`);
      }
    }
    if (flag.type === "list") {
      const before = flags.get(name);
      flags.set(name, [...(Array.isArray(before) ? before : []), ...values]);
    } else {
      if (flags.has(name)) throw usage(`--${name} was given twice`);
      flags.set(name, flag.type === "number" ? readNumber(name, text) : text);
    }
  }
  for (const flag of known.values()) {
    if (flag.required && !flags.has(flag.name)) {
      throw usage(`--${flag.name} is required`);
    }
  }
  const slots = command.positionals ?? [];
  const needed = slots.filter((slot) => slot.required).length;
  if (positionals.length < needed) {
    throw usage(`missing ${slots[positionals.length]?.name ?? "argument"}`);
  }
  if (!slots.some((slot) => slot.rest) && positionals.length > slots.length) {
    throw usage(`unexpected argument ${positionals[slots.length]}`);
  }
  return { flags, positionals, rest };
}

function readNumber(name: string, text: string): number {
  const value = Number(text);
  // Number("") is 0.
  if (text.trim() === "" || !Number.isFinite(value)) {
    throw usage(`--${name} needs a number, not ${text}`);
  }
  return value;
}

// A message may quote an argument, a file, or a server. Its own line breaks
// stay.
function lines(error: unknown): string {
  return messageOf(error).split("\n").map(printable).join("\n");
}

function usage(message: string): GauntletError {
  return new GauntletError("invalid-argument", message);
}

export function formatHelp(command: Command): string {
  const slots = (command.positionals ?? []).map((slot) => {
    const name = slot.rest ? `${slot.name}...` : slot.name;
    return slot.required ? `<${name}>` : `[${name}]`;
  });
  const flags = command.flags ?? [];
  const lines = [
    `usage: ${["gauntlet", ...command.path, ...slots].join(" ")}${flags.length > 0 ? " [options]" : ""}`,
    "",
    command.summary,
  ];
  if (command.detail) lines.push("", command.detail);
  const rows: [string, string][] = [
    ...(command.positionals ?? []).map((slot): [string, string] => [
      slot.name,
      slot.describe,
    ]),
    ...flags.map((flag): [string, string] => [
      `--${flag.name}${flag.type === "boolean" ? "" : ` ${flag.value ?? `<${flag.type}>`}`}`,
      `${flag.describe}${flag.required ? " (required)" : ""}`,
    ]),
  ];
  if (rows.length > 0) {
    const width = Math.max(...rows.map(([left]) => left.length));
    lines.push("", ...rows.map(([l, r]) => `  ${l.padEnd(width)}  ${r}`));
  }
  if (command.examples && command.examples.length > 0) {
    lines.push("", "examples:", ...command.examples.map((item) => `  ${item}`));
  }
  return `${lines.join("\n")}\n`;
}

// The command with the longest path that the arguments start with.
export function findCommand(
  commands: readonly Command[],
  argv: readonly string[],
): Command | undefined {
  let best: Command | undefined;
  for (const command of commands) {
    if (command.path.length <= (best?.path.length ?? 0)) continue;
    if (command.path.every((part, index) => argv[index] === part)) {
      best = command;
    }
  }
  return best;
}

export async function runCommand(
  command: Command,
  argv: readonly string[],
  io: CommandIo,
): Promise<number> {
  const args = argv.slice(command.path.length);
  const own = args.includes("--") ? args.slice(0, args.indexOf("--")) : args;
  if (own.includes("--help")) {
    io.stdout(formatHelp(command));
    return EXIT.ok;
  }
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(command, args);
  } catch (error) {
    io.stderr(`${lines(error)}\n${formatHelp(command).split("\n")[0]}\n`);
    return EXIT.usage;
  }
  const { flags, positionals, rest } = parsed;
  const read = <T>(name: string): T | undefined => {
    if (!command.flags?.some((flag) => flag.name === name)) {
      throw new GauntletError("internal", `--${name} is not declared`);
    }
    return flags.get(name) as T | undefined;
  };
  try {
    return await command.run({
      positionals,
      rest,
      string: (name) => read<string>(name),
      number: (name) => read<number>(name),
      boolean: (name) => read<boolean>(name) === true,
      list: (name) => read<string[]>(name) ?? [],
      stdout: io.stdout,
      stderr: io.stderr,
      cwd: io.cwd,
      env: io.env,
      signal: io.signal,
      clock: io.clock ?? systemClock,
    });
  } catch (error) {
    if (isGauntletError(error)) {
      io.stderr(`${lines(error)}\n`);
      return EXIT.usage;
    }
    throw error;
  }
}
