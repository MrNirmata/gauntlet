import { writeFile } from "node:fs/promises";
import path from "node:path";
import {
  type Command,
  type CommandContext,
  EXIT,
  type Flag,
} from "../base/command.ts";
import { decoders as d, decode } from "../base/decode.ts";
import { messageOf } from "../base/errors.ts";
import { printable } from "../text.ts";
import {
  CONFIG_FLAG,
  JSON_FLAG,
  LEVEL_FLAG,
  loggerOf,
  printJson,
  STATE_FLAG,
  stateDir,
  usage,
} from "./cli-shared.ts";
import { learnPolicy } from "./learn.ts";
import { readState } from "./ledger.ts";
import { collectStats, type GuardStats } from "./stats.ts";

// The commands that read what the journal says about past calls.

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

export const stats: Command = {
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

export const learn: Command = {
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
