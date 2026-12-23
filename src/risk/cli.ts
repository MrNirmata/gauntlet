import { stat } from "node:fs/promises";
import path from "node:path";
import {
  type Command,
  type CommandContext,
  EXIT,
  type Flag,
  type Positional,
} from "../base/command.ts";
import { GauntletError, isGauntletError } from "../base/errors.ts";
import { type Fixed, formatFixed } from "../base/fixed.ts";
import { openFileJournal } from "../journal/file.ts";
import type { FileJournal } from "../journal/settings.ts";
import { printable, printableJson } from "../text.ts";
import { cutText } from "./accounts.ts";
import { configDigest, loadRiskConfig, type RiskConfig } from "./config.ts";
import { dayLoss, drawdown } from "./equity.ts";
import { toText } from "./events.ts";
import { riskStream } from "./gate.ts";
import { killFileOf, readKillRequest, writeKillRequest } from "./kill-file.ts";
import { compareConfigs } from "./limit-changes.ts";
import {
  activeConfig,
  holdingOf,
  isLocked,
  killOffline,
  releaseOffline,
} from "./offline.ts";
import { replayDecisions } from "./replay.ts";
import { type RiskState, readState } from "./state.ts";
import { runStress } from "./stress.ts";
import { RiskModel } from "./var.ts";

const SHOWN_DIFFERENCES = 20;

const DIR: Positional = {
  name: "journal",
  describe: "the directory of the journal",
  required: true,
};
const JSON_FLAG: Flag = {
  name: "json",
  type: "boolean",
  describe: "print one JSON object",
};
const NAME: Flag = {
  name: "name",
  type: "string",
  value: "<name>",
  describe: "which risk gate of the journal, default main",
};
const LIMITS: Flag = {
  name: "limits",
  type: "string",
  value: "<file>",
  describe: "a limits file",
};
const BY: Flag = {
  name: "by",
  type: "string",
  value: "<person>",
  describe: "who does this",
  required: true,
};

type Rows = readonly (readonly [string, string])[];

function show(context: CommandContext, value: unknown, rows: Rows): void {
  if (context.boolean("json")) {
    const text = JSON.stringify(toText(value));
    context.stdout(`${printableJson(text)}\n`);
    return;
  }
  const width = Math.max(0, ...rows.map(([name]) => printable(name).length));
  for (const [name, cell] of rows) {
    context.stdout(
      `${printable(name).padEnd(width)}  ${printable(cell)}`
        .trimEnd()
        .concat("\n"),
    );
  }
}

async function directoryOf(context: CommandContext): Promise<string> {
  const directory = path.resolve(context.cwd, context.positionals[0] ?? "");
  const found = await stat(directory).catch(() => undefined);
  if (found?.isDirectory()) return directory;
  throw new GauntletError("not-found", `no journal at ${directory}`);
}

async function withJournal<T>(
  directory: string,
  context: CommandContext,
  readOnly: boolean,
  task: (journal: FileJournal, stream: string) => Promise<T>,
): Promise<T> {
  const { clock } = context;
  const journal = await openFileJournal(directory, { clock, readOnly });
  try {
    return await task(journal, riskStream(context.string("name")));
  } finally {
    await journal.close();
  }
}

// The state by the journal, which has to have one.
async function stateOf(context: CommandContext): Promise<RiskState> {
  const directory = await directoryOf(context);
  return withJournal(directory, context, true, async (journal, stream) => {
    const state = await readState(journal, stream);
    if (state.limits !== undefined) return state;
    throw new GauntletError("not-found", `the journal has no ${stream}`);
  });
}

async function limitsOf(
  context: CommandContext,
): Promise<RiskConfig | undefined> {
  const file = context.string("limits");
  return file === undefined
    ? undefined
    : loadRiskConfig(path.resolve(context.cwd, file));
}

const checkLimits: Command = {
  path: ["risk", "check-limits"],
  summary: "Check a limits file, and say what it would change.",
  detail:
    "Exit code 1 means that the file is not valid. With --journal it is compared with the limits in force there.",
  positionals: [
    { name: "limits", describe: "the limits file", required: true },
  ],
  flags: [
    {
      name: "journal",
      type: "string",
      value: "<dir>",
      describe: "compare with the limits in force in this journal",
    },
    NAME,
    JSON_FLAG,
  ],
  examples: ["gauntlet risk check-limits examples/risk/limits.json"],
  async run(context) {
    const file = path.resolve(context.cwd, context.positionals[0] ?? "");
    let config: RiskConfig;
    try {
      config = await loadRiskConfig(file);
    } catch (error) {
      if (!isGauntletError(error, "invalid-config")) throw error;
      const problem = error.message;
      show(context, { valid: false, problem }, [
        ["valid", "no"],
        ["problem", problem],
      ]);
      return EXIT.failed;
    }
    const digest = configDigest(config);
    const journal = context.string("journal");
    if (journal === undefined) {
      show(context, { valid: true, digest }, [
        ["valid", "yes"],
        ["digest", digest],
      ]);
      return EXIT.ok;
    }
    const state = await stateOf({ ...context, positionals: [journal] });
    const { tighter, looser } = compareConfigs(activeConfig(state), config);
    show(context, { valid: true, digest, tighter, looser }, [
      ["valid", "yes"],
      ["digest", digest],
      ["holds at once", tighter.join(", ") || "nothing"],
      ["waits", looser.join(", ") || "nothing"],
    ]);
    return EXIT.ok;
  },
};

const status: Command = {
  path: ["risk", "status"],
  summary: "Show the kill switch, the losses, and the limits in force.",
  detail:
    "Reads the journal and asks no venue. Exit code 1 means that the kill switch is engaged, or that --limits names a file that is not in force.",
  positionals: [DIR],
  flags: [NAME, LIMITS, JSON_FLAG],
  async run(context) {
    const state = await stateOf(context);
    const wanted = await limitsOf(context);
    const { kill, curve, snapshot, limits: known } = state;
    const { limits } = activeConfig(state);
    const digest = known?.digest;
    const pending = known?.pending;
    const inForce = wanted && configDigest(wanted) === digest;
    const holding = kill ? holdingOf(state, context.clock.now()) : [];
    const requested = await readKillRequest(
      killFileOf(await directoryOf(context)),
    );
    const orders = state.orders.open().map((item) => item.order.clientId);
    const fall = curve && drawdown(curve.peak, curve.equity);
    const loss = curve && dayLoss(curve.dayStart, curve.equity);
    show(
      context,
      {
        kill:
          kill === undefined ? { engaged: false } : { engaged: true, ...kill },
        holding,
        killRequested: requested !== undefined,
        limitsDigest: digest,
        ...(inForce === undefined ? {} : { limitsInForce: inForce }),
        pendingLimits: pending && {
          digest: pending.digest,
          by: pending.by,
          due: pending.due,
          looser: pending.looser,
        },
        curve,
        drawdown: fall,
        dailyLoss: loss,
        holdings: snapshot?.holdings ?? [],
        openOrders: orders,
        breaches: listOf(state.breaches),
        differences: listOf(state.differences),
        decisions: state.decisions,
        approvals: state.approvals,
      },
      [
        [
          "kill switch",
          kill === undefined
            ? "released"
            : `engaged ${timeOf(kill.t)} by ${kill.by}: ${kill.reason}`,
        ],
        ...holding.map((text): [string, string] => ["  still holds", text]),
        ...(requested === undefined
          ? []
          : [["  requested", `by ${requested.by}`] as [string, string]]),
        ["limits", digest ?? ""],
        ...(inForce === undefined
          ? []
          : [["  the file", inForce ? "in force" : "NOT in force"] as const]),
        ...(pending === undefined
          ? []
          : ([
              [
                "  waiting",
                `${pending.digest} by ${pending.by}, due ${timeOf(pending.due)}`,
              ],
            ] as const)),
        ["equity", amount(curve?.equity)],
        ["peak", amount(curve?.peak)],
        ["drawdown", `${amount(fall)} of at most ${limits.maxDrawdown}`],
        [
          "daily loss",
          `${amount(loss)} of at most ${formatFixed(limits.maxDailyLoss)}`,
        ],
        ...(snapshot?.holdings ?? []).map((item): [string, string] => [
          `  ${item.symbol}`,
          `${formatFixed(item.size)} at ${formatFixed(item.mark)}`,
        ]),
        ["open orders", orders.join(", ") || "none"],
        ["over a limit", listOf(state.breaches).join(", ") || "none"],
        ["differences", listOf(state.differences).join(", ") || "none"],
        ["decisions", `${state.decisions}, ${state.approvals} approved`],
      ],
    );
    return kill === undefined && inForce !== false ? EXIT.ok : EXIT.failed;
  },
};

const kill: Command = {
  path: ["risk", "kill"],
  summary: "Engage the kill switch.",
  detail:
    "When a desk is running on the journal, this leaves a request next to it, which the monitor of the desk picks up in its next round. Exit code 0 then means that the request is there, and not that the orders are gone.",
  positionals: [DIR],
  flags: [
    BY,
    {
      name: "reason",
      type: "string",
      value: "<text>",
      describe: "why",
      required: true,
    },
    NAME,
    JSON_FLAG,
  ],
  examples: ['gauntlet risk kill ./journal --by ann --reason "bad quotes"'],
  async run(context) {
    const directory = await directoryOf(context);
    const by = cutText(context.string("by"));
    const reason = cutText(context.string("reason"));
    try {
      await withJournal(directory, context, false, (journal, stream) =>
        killOffline(journal, stream, { by, reason, t: context.clock.now() }),
      );
    } catch (error) {
      if (!isLocked(error)) throw error;
      const file = killFileOf(directory);
      await writeKillRequest(file, { by, reason });
      show(context, { engaged: false, requested: true, file }, [
        ["kill switch", "requested, a running desk has the journal"],
        ["request", file],
      ]);
      return EXIT.ok;
    }
    show(context, { engaged: true, requested: false }, [
      ["kill switch", `engaged by ${by}: ${reason}`],
    ]);
    return EXIT.ok;
  },
};

const release: Command = {
  path: ["risk", "release"],
  summary: "Release the kill switch of a desk that is not running.",
  detail:
    "Refused with exit code 1 while the journal shows that the cause still holds. A drawdown holds until two people accept it.",
  positionals: [DIR],
  flags: [
    BY,
    {
      name: "accept-drawdown-with",
      type: "string",
      value: "<person>",
      describe: "a second person who agrees to count the drawdown from here",
    },
    NAME,
    JSON_FLAG,
  ],
  async run(context) {
    const directory = await directoryOf(context);
    const by = context.string("by") ?? "";
    const second = context.string("accept-drawdown-with");
    try {
      if ((await readKillRequest(killFileOf(directory))) !== undefined) {
        throw new GauntletError(
          "denied",
          `a kill request is waiting in ${killFileOf(directory)}`,
        );
      }
      await withJournal(directory, context, false, (journal, stream) =>
        releaseOffline(journal, stream, {
          by,
          ...(second === undefined ? {} : { drawdownApprovedBy: second }),
          t: context.clock.now(),
        }),
      );
    } catch (error) {
      if (!isGauntletError(error, "denied")) throw error;
      show(context, { released: false, reason: error.message }, [
        ["released", "no"],
        ["reason", error.message],
      ]);
      return EXIT.failed;
    }
    show(context, { released: true }, [["released", `by ${by}`]]);
    return EXIT.ok;
  },
};

const stress: Command = {
  path: ["risk", "stress"],
  summary: "Put the last recorded positions through the stress scenarios.",
  detail:
    "The scenarios come from --limits, or from the limits in force. Exit code 1 means that one of them liquidates the account.",
  positionals: [DIR],
  flags: [NAME, LIMITS, JSON_FLAG],
  async run(context) {
    const state = await stateOf(context);
    const config = (await limitsOf(context)) ?? activeConfig(state);
    const { curve, snapshot, history } = state;
    if (curve === undefined || snapshot === undefined) {
      throw new GauntletError("not-found", "the journal has no positions");
    }
    const results = runStress(
      {
        equity: curve.equity,
        maintenance: snapshot.maintenance,
        positions: snapshot.holdings,
      },
      config,
      history && new RiskModel(history.panel, config.settings.ewmaDecay),
    );
    show(context, { t: curve.t, equity: curve.equity, results }, [
      ["positions of", timeOf(curve.t)],
      ["equity", formatFixed(curve.equity)],
      ...results.map((item): [string, string] => [
        item.name,
        `${item.result.toFixed(2)}, leaves ${item.equityAfter.toFixed(2)}${item.liquidated ? ", LIQUIDATED" : ""}`,
      ]),
    ]);
    return results.some((item) => item.liquidated) ? EXIT.failed : EXIT.ok;
  },
};

const replay: Command = {
  path: ["risk", "replay"],
  summary: "Take every recorded decision again and compare.",
  detail: "Exit code 1 means that a decision came out differently.",
  positionals: [DIR],
  flags: [NAME, JSON_FLAG],
  async run(context) {
    const directory = await directoryOf(context);
    const report = await withJournal(directory, context, true, replayDecisions);
    show(context, report, [
      ["decisions", String(report.decisions)],
      ["approved", String(report.approved)],
      ["differences", String(report.differing)],
      ...report.differences
        .slice(0, SHOWN_DIFFERENCES)
        .map((item): [string, string] => [
          `record ${item.seq}`,
          `${item.id} ${item.what}: recorded ${item.recorded}, now ${item.recomputed}`,
        ]),
    ]);
    return report.differing === 0 ? EXIT.ok : EXIT.failed;
  },
};

function listOf(lines: string): readonly string[] {
  return lines === "" ? [] : lines.split("\n");
}

function amount(value: Fixed | undefined): string {
  return value === undefined ? "unknown" : formatFixed(value);
}

function timeOf(t: number): string {
  const date = new Date(t);
  return Number.isNaN(date.getTime()) ? String(t) : date.toISOString();
}

export const commands: readonly Command[] = [
  checkLimits,
  status,
  kill,
  release,
  stress,
  replay,
];
