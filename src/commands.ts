import {
  type Command,
  EXIT,
  findCommand,
  formatHelp,
  runCommand,
} from "./base/command.ts";
import { printable } from "./text.ts";

type Group = {
  // The directory in src, which is not always the word.
  readonly module: string;
  readonly summary: string;
  load(): Promise<{ readonly commands: readonly Command[] }>;
};

// The first word of a command names the module that has it. A module is
// loaded when its word is used, so `gauntlet run` does not pay for the rest.
export const GROUPS: Readonly<Record<string, Group>> = {
  agent: {
    module: "runtime",
    summary: "run an agent that survives a crash, and answer what it asks",
    load: () => import("./runtime/cli.ts"),
  },
  guard: {
    module: "guard",
    summary: "stand between an MCP client and its servers",
    load: () => import("./guard/cli.ts"),
  },
  policy: {
    module: "policy",
    summary: "check, test, and explain the policy a tool call is held to",
    load: () => import("./policy/cli.ts"),
  },
  eval: {
    module: "evals",
    summary:
      "measure an agent over many trials, compare two, and gate a change",
    load: () => import("./evals/cli.ts"),
  },
  journal: {
    module: "journal",
    summary: "verify, read, and export the record of what was done",
    load: () => import("./journal/cli.ts"),
  },
  research: {
    module: "research",
    summary: "test a trading strategy, and count every try",
    load: () => import("./research/cli.ts"),
  },
  risk: {
    module: "risk",
    summary: "check limits, see the state of a desk, and stop it",
    load: () => import("./risk/cli.ts"),
  },
  desk: {
    module: "desk",
    summary: "run a strategy or an agent on paper, and explain every order",
    load: () => import("./desk/cli.ts"),
  },
  data: {
    module: "market",
    summary: "fetch, verify, and inspect market data",
    load: () => import("./market/cli.ts"),
  },
  venue: {
    module: "venue",
    summary: "run the simulated exchange",
    load: () => import("./venue/cli.ts"),
  },
  console: {
    module: "console",
    summary: "a page to see what agents and desks did, and to answer them",
    load: () => import("./console/cli.ts"),
  },
};

export function isGroup(word: string | undefined): word is string {
  return word !== undefined && Object.hasOwn(GROUPS, word);
}

export function formatGroups(): string {
  const width = Math.max(...Object.keys(GROUPS).map((name) => name.length));
  return Object.entries(GROUPS)
    .map(
      ([name, { summary }]) => `  gauntlet ${name.padEnd(width)}  ${summary}\n`,
    )
    .join("");
}

export async function runGroup(
  argv: readonly string[],
  stdout: NodeJS.WritableStream,
  stderr: NodeJS.WritableStream,
  signal: AbortSignal,
): Promise<number> {
  const [name = ""] = argv;
  const group = GROUPS[name];
  if (!group) {
    stderr.write(`unknown command ${printable(name)}\n`);
    return EXIT.usage;
  }
  const { commands } = await group.load();
  const command = findCommand(commands, argv);
  const help = argv[1] === "--help" || argv[1] === "-h";
  // `gauntlet guard` runs by itself and has commands under it. Its help has to
  // name both.
  if (command && !(help && command.path.length === 1)) {
    return runCommand(command, argv, {
      stdout: (text) => void stdout.write(text),
      stderr: (text) => void stderr.write(text),
      cwd: process.cwd(),
      env: process.env,
      signal,
    });
  }
  if (command) stdout.write(`${formatHelp(command).trimEnd()}\n\n`);
  if (!help && argv.length > 1) {
    stderr.write(`unknown command ${printable(argv.slice(0, 2).join(" "))}\n`);
  }
  (help ? stdout : stderr).write(formatGroup(name, group.summary, commands));
  return help ? EXIT.ok : EXIT.usage;
}

function formatGroup(
  name: string,
  summary: string,
  commands: readonly Command[],
): string {
  const names = commands.map((command) => command.path.join(" "));
  const width = Math.max(...names.map((item) => item.length));
  const lines = commands.map(
    (command, index) =>
      `  gauntlet ${(names[index] as string).padEnd(width)}  ${command.summary}\n`,
  );
  return `${name}: ${summary}\n\n${lines.join("")}\ngauntlet ${name} <command> --help lists the options.\n`;
}
