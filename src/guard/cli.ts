import { randomBytes } from "node:crypto";
import { readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  type Command,
  type CommandContext,
  EXIT,
  type Flag,
} from "../base/command.ts";
import { decoders as d, decode } from "../base/decode.ts";
import { GauntletError, isGauntletError, messageOf } from "../base/errors.ts";
import { atomicWriteFile } from "../base/files.ts";
import { createLogger, type Logger, type LogLevel } from "../base/log.ts";
import { OtlpExporter } from "../base/otlp.ts";
import { Prng } from "../base/prng.ts";
import { printable, printableJson } from "../text.ts";
import { bareSetup, type GuardSetup, loadSetup, stateRoot } from "./config.ts";
import {
  decidePending,
  listPending,
  type PendingApproval,
  serveControl,
} from "./control.ts";
import { diagnose } from "./doctor.ts";
import type { FleetDeps } from "./fleet.ts";
import { Gateway } from "./gateway.ts";
import { serveHttp } from "./http.ts";
import { learnPolicy } from "./learn.ts";
import { readState } from "./ledger.ts";
import { diffDefinitions, PinStore } from "./pins.ts";
import { type ReviewedTool, reviewServers } from "./review.ts";
import { collectStats, type GuardStats } from "./stats.ts";
import { serveStdio } from "./stdio.ts";
import { diffText, type Rewrite, unwrapConfig, wrapConfig } from "./wrap.ts";

const JSON_FLAG: Flag = {
  name: "json",
  type: "boolean",
  describe: "print one JSON object",
};
const STATE_FLAG: Flag = {
  name: "state-dir",
  type: "string",
  value: "<dir>",
  describe: "where the journal and the approvals are",
};
const CONFIG_FLAG: Flag = {
  name: "config",
  type: "string",
  value: "<file>",
  describe: "the configuration of the gateway",
};
const LEVEL_FLAG: Flag = {
  name: "log-level",
  type: "string",
  choices: ["debug", "info", "warn", "error"],
  describe: "what is logged on stderr, warn by default",
};

// Which servers, for a command that starts them.
const SETUP_FLAGS: readonly Flag[] = [
  CONFIG_FLAG,
  {
    name: "name",
    type: "string",
    describe: "the name of the one server, server by default",
  },
  {
    name: "url",
    type: "string",
    describe: "a server over HTTP in place of a command",
  },
  {
    name: "header-env",
    type: "list",
    value: "<Name=VAR>",
    describe: "a header for --url, with its value from a variable",
  },
  {
    name: "pass-env",
    type: "list",
    value: "<A,B>",
    describe: "variables the server may see",
  },
  {
    name: "policy",
    type: "string",
    value: "<file>",
    describe: "the policy, in place of the built-in one",
  },
  {
    name: "observe",
    type: "boolean",
    describe: "record what would be blocked, and block nothing",
  },
  {
    name: "label",
    type: "list",
    value: "<key=value>",
    describe: "a label the policy can read",
  },
  STATE_FLAG,
  {
    name: "lock-file",
    type: "string",
    value: "<file>",
    describe: "where the approved tool definitions are",
  },
  {
    name: "was",
    type: "string",
    describe: "written by wrap for unwrap, and not used here",
  },
  LEVEL_FLAG,
];

const TRACES_FLAG: Flag = {
  name: "traces",
  type: "string",
  value: "<url>",
  describe:
    "send spans to this OTLP address, such as http://localhost:4318/v1/traces",
};

function loggerOf(context: CommandContext): Logger {
  return createLogger({
    level: (context.string("log-level") ?? "warn") as LogLevel,
    clock: context.clock,
    write: (line) => context.stderr(`${line}\n`),
  });
}

function depsOf(context: CommandContext, logger: Logger): FleetDeps {
  return {
    env: context.env,
    clock: context.clock,
    logger,
    prng: new Prng(randomBytes(4).readUInt32LE()),
    fetch: (url, init) => fetch(url, init),
  };
}

function setupOf(context: CommandContext): Promise<GuardSetup> | GuardSetup {
  const { cwd, env, rest } = context;
  const config = context.string("config");
  const url = context.string("url");
  const given = [config, url, rest.length > 0 ? "" : undefined];
  if (given.filter((item) => item !== undefined).length !== 1) {
    throw usage(
      "say which servers: --config <file>, --url <url>, or a command after --",
    );
  }
  if (config !== undefined) {
    for (const flag of ["name", "policy", "lock-file", "state-dir"]) {
      if (context.string(flag) !== undefined) {
        throw usage(`--${flag} does not go with --config. Set it in the file`);
      }
    }
    if (
      context.boolean("observe") ||
      ["label", "pass-env", "header-env"].some(
        (flag) => context.list(flag).length > 0,
      )
    ) {
      throw usage("with --config, everything about the servers is in the file");
    }
    return loadSetup(config, { cwd, env });
  }
  const optional = {
    policy: context.string("policy"),
    stateDir: context.string("state-dir"),
    lockFile: context.string("lock-file"),
  };
  const headers = pairs(context.list("header-env"), "header-env").map(
    ([name, variable]): [string, string] => {
      const value = env[variable];
      if (value === undefined) throw usage(`${variable} is not set`);
      return [name, value];
    },
  );
  return bareSetup(
    {
      name: context.string("name") ?? "server",
      ...(url === undefined ? { command: rest } : { url }),
      headers: Object.fromEntries(headers),
      passEnv: context.list("pass-env"),
      observe: context.boolean("observe"),
      labels: Object.fromEntries(pairs(context.list("label"), "label")),
      ...(optional.policy === undefined ? {} : { policy: optional.policy }),
      ...(optional.stateDir === undefined
        ? {}
        : { stateDir: optional.stateDir }),
      ...(optional.lockFile === undefined
        ? {}
        : { lockFile: optional.lockFile }),
    },
    { cwd, env },
  );
}

function pairs(items: readonly string[], flag: string): [string, string][] {
  return items.map((item) => {
    const at = item.indexOf("=");
    if (at < 1) throw usage(`--${flag} takes name=value`);
    return [item.slice(0, at), item.slice(at + 1)];
  });
}

function usage(message: string): GauntletError {
  return new GauntletError("invalid-argument", message);
}

// Opens the gateway, serves until serve is done, and closes everything in an
// order that lets the last records reach the journal.
async function withGateway(
  context: CommandContext,
  serve: (gateway: Gateway) => Promise<void>,
): Promise<number> {
  const logger = loggerOf(context);
  const setup = await setupOf(context);
  const deps = depsOf(context, logger);
  const traces = context.string("traces");
  const exporter =
    traces === undefined
      ? undefined
      : new OtlpExporter({
          url: traces,
          fetch,
          clock: context.clock,
          prng: deps.prng,
          resource: { "service.name": "gauntlet-guard" },
          logger,
        });
  const gateway = await Gateway.open({
    ...deps,
    setup,
    ...(exporter ? { exporter } : {}),
  });
  try {
    const control = await serveControl(gateway);
    try {
      await serve(gateway);
    } finally {
      await control.close();
    }
  } finally {
    await gateway.close();
    await exporter?.shutdown();
  }
  return EXIT.ok;
}

const guard: Command = {
  path: ["guard"],
  summary: "stand between an MCP client and its servers",
  detail: [
    "Takes the place of the server command in the configuration of a client.",
    "Every tool call is checked against a policy and written to a journal",
    "before it goes to the server. The protocol is on stdin and stdout, and",
    "everything else is on stderr.",
  ].join("\n"),
  flags: [...SETUP_FLAGS, TRACES_FLAG],
  examples: [
    "gauntlet guard -- node server.js",
    "gauntlet guard --policy guard.policy --observe -- node server.js",
    "gauntlet guard --config guard.json",
  ],
  run: (context) =>
    withGateway(context, (gateway) =>
      serveStdio(
        gateway,
        { input: process.stdin, output: process.stdout },
        context.signal,
      ),
    ),
};

const http: Command = {
  path: ["guard", "http"],
  summary: "serve many clients over Streamable HTTP",
  flags: [
    ...SETUP_FLAGS,
    TRACES_FLAG,
    {
      name: "no-auth",
      type: "boolean",
      describe: "let every process of this machine in, on loopback only",
    },
  ],
  examples: ["gauntlet guard http --config guard.json"],
  run: (context) =>
    withGateway(context, async (gateway) => {
      const front = await serveHttp(gateway, {
        open: context.boolean("no-auth"),
      });
      context.stderr(`listening on ${front.url}\n`);
      const { signal } = context;
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      await front.close();
    }),
};

type Look = {
  readonly server: string;
  readonly tool: ReviewedTool;
  // Taken as it is by the first start, without anyone looking.
  readonly fresh: boolean;
};

async function review(context: CommandContext): Promise<{
  readonly setup: GuardSetup;
  readonly pins: PinStore;
  readonly open: readonly Look[];
  readonly gone: readonly { server: string; name: string }[];
  readonly problems: readonly string[];
}> {
  const setup = await setupOf(context);
  const deps = depsOf(context, loggerOf(context));
  const pins = new PinStore(setup.lockFile, deps.clock, deps.prng);
  const servers = await reviewServers(setup, deps, pins);
  return {
    setup,
    pins,
    open: servers.flatMap(({ server, tools, unseen }) =>
      tools
        .filter((tool) => tool.status !== "approved")
        .map((tool) => ({ server, tool, fresh: unseen })),
    ),
    gone: servers.flatMap(({ server, gone }) =>
      gone.map((name) => ({ server, name })),
    ),
    problems: servers.flatMap(({ server, problem }) =>
      problem === undefined ? [] : [`${server}: ${problem}`],
    ),
  };
}

type Review = Awaited<ReturnType<typeof review>>;

function printReview(context: CommandContext, found: Review): void {
  for (const { server, tool } of found.open) {
    const { definition, approved, findings, status, effect } = tool;
    context.stdout(
      `${status} ${printable(`${server}/${definition.name}`)}, effect ${effect}\n`,
    );
    for (const line of diffDefinitions(approved, definition)) {
      context.stdout(`  ${printable(line)}\n`);
    }
    for (const { severity, code, where, detail } of findings) {
      context.stdout(
        `  ${severity === "high" ? "finding" : "hint"} ${code} in ${printable(where)}: ${printable(detail)}\n`,
      );
    }
  }
  for (const { server, name } of found.gone) {
    context.stdout(`gone ${printable(`${server}/${name}`)}\n`);
  }
  for (const problem of found.problems) {
    context.stderr(`${printable(problem)}\n`);
  }
}

const diff: Command = {
  path: ["guard", "diff"],
  summary: "show how the tools differ from what was approved",
  detail:
    "Starts the servers and asks for their tools. Exit 1 when something differs.",
  flags: [...SETUP_FLAGS, JSON_FLAG],
  async run(context) {
    const found = await review(context);
    const { open, gone, problems } = found;
    if (context.boolean("json")) {
      printJson(context, {
        lockFile: found.setup.lockFile,
        tools: open.map(({ server, tool }) => ({
          server,
          tool: tool.definition.name,
          status: tool.status,
          effect: tool.effect,
          diff: diffDefinitions(tool.approved, tool.definition),
          findings: tool.findings,
        })),
        gone,
        problems,
      });
    } else {
      printReview(context, found);
    }
    if (problems.length > 0) return EXIT.usage;
    if (open.length + gone.length > 0) return EXIT.failed;
    if (!context.boolean("json")) {
      context.stdout("every tool is the one that was approved\n");
    }
    return EXIT.ok;
  },
};

const pin: Command = {
  path: ["guard", "pin"],
  summary: "approve the tools as they are now",
  detail:
    "Shows what differs from the lock file. With --yes it is written there, and a\nrunning gateway takes it from there.",
  positionals: [
    {
      name: "tool",
      describe: "a tool, or server/tool. All of them when left out",
      rest: true,
    },
  ],
  flags: [
    ...SETUP_FLAGS,
    { name: "yes", type: "boolean", describe: "write the lock file" },
  ],
  examples: ["gauntlet guard pin --yes files/read_file --config guard.json"],
  async run(context) {
    const all = await review(context);
    const names = context.positionals;
    const wanted = (server: string, name: string): boolean =>
      names.length === 0 ||
      names.includes(name) ||
      names.includes(`${server}/${name}`);
    const found = {
      ...all,
      open: all.open.filter((item) =>
        wanted(item.server, item.tool.definition.name),
      ),
      gone: all.gone.filter((item) => wanted(item.server, item.name)),
    };
    printReview(context, found);
    if (found.problems.length > 0) return EXIT.usage;
    const count = found.open.length + found.gone.length;
    if (count === 0) {
      if (names.length > 0) throw usage("no tool of that name waits");
      context.stdout("nothing to approve\n");
      return EXIT.ok;
    }
    if (!context.boolean("yes")) {
      context.stderr(
        "Nothing was approved. Read the lines above, and run it again with --yes\n",
      );
      return EXIT.failed;
    }
    const servers = new Set([
      ...found.open.map((item) => item.server),
      ...found.gone.map((item) => item.server),
    ]);
    for (const server of servers) {
      await found.pins.record(
        server,
        found.open
          .filter((item) => item.server === server)
          .map((item) => item.tool.definition),
        "person",
        found.gone
          .filter((item) => item.server === server)
          .map((item) => item.name),
      );
    }
    context.stdout(`${count} written to ${printable(found.pins.path)}\n`);
    return EXIT.ok;
  },
};

// The state directories a command without --config looks at.
async function stateDirs(context: CommandContext): Promise<readonly string[]> {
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
async function stateDir(context: CommandContext): Promise<string> {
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

async function waiting(
  context: CommandContext,
): Promise<readonly PendingApproval[]> {
  const asker = { clock: context.clock, logger: loggerOf(context) };
  const found: PendingApproval[] = [];
  for (const dir of await stateDirs(context)) {
    found.push(...(await listPending(dir, asker)));
  }
  return found;
}

function printCall(context: CommandContext, call: PendingApproval): void {
  const { args, exact, expiresAt } = call;
  const seconds = Math.max(
    0,
    Math.round((expiresAt - context.clock.now()) / 1000),
  );
  const rows = [
    ["id", call.id],
    ["runs", `${call.server}/${call.tool}`],
    ["for", `${call.principal}, session ${call.session}`],
    ["because", call.reason],
    ["expires", `in ${seconds} s`],
  ];
  for (const [name = "", text = ""] of rows) {
    context.stdout(`${name.padEnd(8)} ${printable(text)}\n`);
  }
  const shown =
    args === undefined
      ? "not in the journal"
      : printableJson(JSON.stringify(args, null, 2));
  context.stdout(`with     ${shown.replaceAll("\n", "\n         ")}\n`);
  if (!exact) {
    context.stdout("         Secrets were taken out of these arguments\n");
  }
}

const pending: Command = {
  path: ["guard", "pending"],
  summary: "list the calls that wait for a person",
  flags: [CONFIG_FLAG, STATE_FLAG, LEVEL_FLAG, JSON_FLAG],
  async run(context) {
    const calls = (await waiting(context)).filter(
      (call) => call.state === "pending",
    );
    if (context.boolean("json")) {
      printJson(context, { pending: calls });
      return EXIT.ok;
    }
    if (calls.length === 0) context.stdout("nothing waits\n");
    for (const [index, call] of calls.entries()) {
      if (index > 0) context.stdout("\n");
      printCall(context, call);
    }
    return EXIT.ok;
  },
};

function decide(word: "approve" | "deny"): Command {
  const granted = word === "approve";
  return {
    path: ["guard", word],
    summary: granted
      ? "let one waiting call run, once"
      : "refuse one waiting call",
    ...(granted
      ? {
          detail:
            "Shows what will run, and approves it with --yes. The approval holds for this\nserver, tool, arguments, and policy, one time, until it expires.",
        }
      : {}),
    positionals: [
      { name: "id", describe: "from guard pending", required: true },
    ],
    flags: [
      CONFIG_FLAG,
      STATE_FLAG,
      LEVEL_FLAG,
      ...(granted
        ? [
            {
              name: "yes",
              type: "boolean",
              describe: "approve it",
            } as const,
          ]
        : []),
    ],
    async run(context) {
      const [id = ""] = context.positionals;
      const call = (await waiting(context)).find((item) => item.id === id);
      if (call?.state !== "pending") {
        throw new GauntletError(
          "not-found",
          call
            ? `${id} was decided already: ${call.state}`
            : `nothing waits with the id ${id}`,
        );
      }
      printCall(context, call);
      if (granted && !context.boolean("yes")) {
        context.stderr(
          "Nothing was approved. Read the lines above, and run it again with --yes\n",
        );
        return EXIT.failed;
      }
      const { env, clock } = context;
      const by = env.USER ?? env.USERNAME ?? "unknown";
      const logger = loggerOf(context);
      await decidePending(call, granted, by, { clock, logger });
      context.stdout(granted ? "approved\n" : "denied\n");
      return EXIT.ok;
    },
  };
}

const SINCE_FLAG: Flag = {
  name: "since",
  type: "string",
  value: "<duration>",
  describe: "only the last 1h, 7d, and so on",
};

async function records(context: CommandContext) {
  const since = context.string("since");
  return readState(await stateDir(context), {
    clock: context.clock,
    logger: loggerOf(context),
    ...(since === undefined
      ? {}
      : { since: context.clock.now() - decode(d.duration, since) }),
  });
}

const stats: Command = {
  path: ["guard", "stats"],
  summary: "count what the journal says about the calls",
  flags: [CONFIG_FLAG, STATE_FLAG, SINCE_FLAG, LEVEL_FLAG, JSON_FLAG],
  async run(context) {
    const found = await collectStats(await records(context));
    if (context.boolean("json")) printJson(context, found);
    else context.stdout(formatStats(found));
    return EXIT.ok;
  },
};

function formatStats(found: GuardStats): string {
  const { from, to, tools, reasons } = found;
  if (from === undefined || to === undefined) return "no calls\n";
  const day = (ms: number): string => new Date(ms).toISOString();
  const ms = (value: number | undefined): string =>
    value === undefined ? "-" : value.toFixed(value < 10 ? 1 : 0);
  const rows = tools.map((tool) => [
    printable(tool.server === "" ? tool.tool : `${tool.server}/${tool.tool}`),
    ...[
      tool.calls,
      tool.forwarded,
      tool.refused,
      tool.held,
      tool.wouldStop,
      tool.failed,
      tool.toolErrors,
      tool.secrets,
      tool.cut,
    ].map(String),
    ms(tool.p50Ms),
    ms(tool.p99Ms),
  ]);
  const head =
    "tool calls ran refused held would-stop failed tool-errors secrets cut p50-ms p99-ms";
  const lines = [
    `${day(from)} to ${day(to)}, ${found.sessions} sessions`,
    "",
    ...table([head.split(" "), ...rows]),
  ];
  if (reasons.length > 0) {
    lines.push(
      "",
      ...table([
        ["stopped-by", "rule", "calls"],
        ...reasons.map((item) => [
          item.stage,
          printable(item.rule === "" ? "-" : item.rule),
          String(item.count),
        ]),
      ]),
    );
  }
  if (found.tripped > 0) {
    lines.push("", `${found.tripped} sessions sent a planted secret`);
  }
  if (found.unfinished > 0) {
    lines.push("", `${found.unfinished} calls went out and have no end`);
  }
  return `${lines.join("\n")}\n`;
}

// The first column to the left, and numbers to the right.
function table(rows: readonly (readonly string[])[]): string[] {
  const widths = (rows[0] ?? []).map((_, column) =>
    Math.max(...rows.map((row) => row[column]?.length ?? 0)),
  );
  return rows.map((row) =>
    row
      .map((text, column) => {
        const width = widths[column] ?? 0;
        const number = /^[\d.-]+$/.test(rows[1]?.[column] ?? "");
        return number ? text.padStart(width) : text.padEnd(width);
      })
      .join("  ")
      .trimEnd(),
  );
}

const learn: Command = {
  path: ["guard", "learn"],
  summary: "draft a policy from the calls in the journal",
  detail:
    "The draft lets through what was seen and denies the rest. Read it before it is\nused: an attack that is in the journal is in the draft.",
  flags: [
    CONFIG_FLAG,
    STATE_FLAG,
    SINCE_FLAG,
    LEVEL_FLAG,
    {
      name: "out",
      type: "string",
      value: "<file>",
      describe: "write it to a new file, and not to stdout",
    },
  ],
  async run(context) {
    const draft = await learnPolicy(await records(context));
    const out = context.string("out");
    if (out === undefined) context.stdout(draft.text);
    else await writeNew(path.resolve(context.cwd, out), draft.text);
    context.stderr(
      `a draft from ${draft.calls} calls. Read it before you use it\n`,
    );
    if (draft.uncovered > 0) {
      context.stderr(`${draft.uncovered} of the calls are denied by it\n`);
    }
    return EXIT.ok;
  },
};

async function writeNew(file: string, text: string): Promise<void> {
  try {
    await writeFile(file, text, { flag: "wx", mode: 0o600 });
  } catch (error) {
    throw usage(`cannot make ${file}: ${messageOf(error)}`);
  }
}

const BACKUP = ".before-gauntlet";
const MAX_CLIENT_CONFIG = 16 * 1024 * 1024;

const DRY_FLAG: Flag = {
  name: "dry-run",
  type: "boolean",
  describe: "print what would change, and change nothing",
};

const wrap: Command = {
  path: ["guard", "wrap"],
  summary: "put every server of an MCP client behind the gateway",
  detail: `Rewrites the mcpServers of a client's configuration. The file as it was is kept\nbeside it with the ending ${BACKUP}.`,
  positionals: [
    {
      name: "config.json",
      describe: "the configuration of the client",
      required: true,
    },
  ],
  flags: [
    DRY_FLAG,
    {
      name: "policy",
      type: "string",
      value: "<file>",
      describe: "the policy for all of them",
    },
    {
      name: "observe",
      type: "boolean",
      describe: "record what would be blocked, and block nothing",
    },
    {
      name: "launcher",
      type: "string",
      describe: 'what starts gauntlet, such as "npx -y gauntlet"',
    },
  ],
  run(context) {
    const policy = context.string("policy");
    return change(context, BACKUP, (text) =>
      wrapConfig(text, {
        launcher: (context.string("launcher") ?? "gauntlet")
          .split(" ")
          .filter((part) => part !== ""),
        observe: context.boolean("observe"),
        // The client starts it from a directory of its own.
        ...(policy === undefined
          ? {}
          : { policy: path.resolve(context.cwd, policy) }),
      }),
    );
  },
};

const unwrap: Command = {
  path: ["guard", "unwrap"],
  summary: "take the servers of an MCP client from behind the gateway",
  positionals: [
    {
      name: "config.json",
      describe: "the configuration of the client",
      required: true,
    },
  ],
  flags: [DRY_FLAG],
  run: (context) => change(context, undefined, unwrapConfig),
};

async function change(
  context: CommandContext,
  ending: string | undefined,
  rewrite: (text: string) => Rewrite,
): Promise<number> {
  const [name = ""] = context.positionals;
  let file = path.resolve(context.cwd, name);
  let before: string;
  try {
    // Behind a link in a home directory that is under version control.
    file = await realpath(file);
    if ((await stat(file)).size > MAX_CLIENT_CONFIG) {
      throw usage(`${name} is over 16 MiB`);
    }
    before = await readFile(file, "utf8");
  } catch (error) {
    if (isGauntletError(error)) throw error;
    throw usage(`cannot read ${name}: ${messageOf(error)}`);
  }
  const { text, changed, kept } = rewrite(before);
  for (const { name: server, reason } of kept) {
    context.stderr(`${printable(server)} stays as it is: ${reason}\n`);
  }
  if (changed.length === 0) {
    context.stdout("nothing to change\n");
    return EXIT.ok;
  }
  for (const line of diffText(before, text)) {
    context.stdout(`${printable(line)}\n`);
  }
  if (context.boolean("dry-run")) return EXIT.ok;
  if (ending !== undefined) {
    // It can hold keys, so it is no more open than the file.
    const { mode } = await stat(file);
    await atomicWriteFile(file + ending, before, { mode: mode & 0o777 });
    context.stdout(`the file as it was: ${printable(file + ending)}\n`);
  }
  await atomicWriteFile(file, text);
  context.stdout(`${changed.length} servers changed\n`);
  return EXIT.ok;
}

const doctor: Command = {
  path: ["guard", "doctor"],
  summary: "check a configuration, its servers, and its journal",
  detail: "Starts every server once. Exit 1 when something would not work.",
  flags: [...SETUP_FLAGS, JSON_FLAG],
  async run(context) {
    const setup = await setupOf(context);
    const checks = await diagnose(setup, depsOf(context, loggerOf(context)));
    if (context.boolean("json")) {
      printJson(context, { checks });
    } else {
      const width = Math.max(...checks.map(({ about }) => about.length));
      for (const { state, about, text } of checks) {
        const [first = "", ...more] = text.trimEnd().split("\n");
        context.stdout(
          `${state.padEnd(4)}  ${printable(about).padEnd(width)}  ${printable(first)}\n`,
        );
        for (const line of more) context.stdout(`      ${printable(line)}\n`);
      }
    }
    return checks.some(({ state }) => state === "bad") ? EXIT.failed : EXIT.ok;
  },
};

function printJson(context: CommandContext, value: unknown): void {
  context.stdout(`${printableJson(JSON.stringify(value, null, 2))}\n`);
}

export const commands: readonly Command[] = [
  guard,
  http,
  diff,
  pin,
  pending,
  decide("approve"),
  decide("deny"),
  stats,
  learn,
  wrap,
  unwrap,
  doctor,
];
