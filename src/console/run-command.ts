import type { Clock } from "../base/clock.ts";
import type { Command, CommandContext } from "../base/command.ts";
import { GauntletError } from "../base/errors.ts";

// Runs a command of the command line in this process. What a command prints
// and what it checks is then the same here as on a terminal, and there is no
// second version of it that could come to differ.

export type Said = {
  readonly code: number;
  // What was printed, one item for each time something was.
  readonly out: readonly string[];
  readonly err: string;
};

export type Given = {
  readonly positionals?: readonly string[];
  // The values go in as values and are never read as a command line, so a
  // reason that starts with -- is a reason.
  readonly strings?: Readonly<Record<string, string | undefined>>;
  readonly booleans?: readonly string[];
};

export type Person = {
  readonly by: string;
  readonly cwd: string;
  readonly clock: Clock;
  readonly signal: AbortSignal;
};

export async function runQuietly(
  commands: readonly Command[],
  path: string,
  { positionals = [], strings = {}, booleans = [] }: Given,
  { by, cwd, clock, signal }: Person,
): Promise<Said> {
  const command = commands.find((item) => item.path.join(" ") === path);
  if (!command) throw new GauntletError("internal", `there is no ${path}`);
  const out: string[] = [];
  let err = "";
  const context: CommandContext = {
    positionals,
    rest: [],
    string: (name) => strings[name],
    number: () => undefined,
    boolean: (name) => booleans.includes(name),
    list: () => [],
    stdout: (chunk) => {
      out.push(chunk);
    },
    stderr: (chunk) => {
      err += chunk;
    },
    cwd,
    // The gateway takes the name from here.
    env: { USER: by },
    signal,
    clock,
  };
  return { code: await command.run(context), out, err };
}
