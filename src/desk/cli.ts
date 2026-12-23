import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { VirtualClock } from "../base/clock.ts";
import { type Command, type CommandContext, EXIT } from "../base/command.ts";
import { GauntletError } from "../base/errors.ts";
import { type Fixed, fixed, formatFixed } from "../base/fixed.ts";
import { digest, type Json, parseJson } from "../base/json.ts";
import { createLogger } from "../base/log.ts";
import { Prng } from "../base/prng.ts";
import {
  type Journal,
  memoryJournal,
  openFileJournal,
} from "../journal/index.ts";
import {
  type Dataset,
  type FetchLike,
  HyperliquidInfo,
  loadDataset,
  MarketStream,
  type SocketConstructor,
  synthesize,
} from "../market/index.ts";
import { fileLoader, formatDiagnostic, loadPolicy } from "../policy/index.ts";
import { type CostModel, readBundle } from "../research/index.ts";
import { killFileOf, loadRiskConfig, riskStream } from "../risk/index.ts";
import { printable, printableJson } from "../text.ts";
import { readLedger } from "./attribution.ts";
import { loadDeskConfig } from "./config.ts";
import { decodeDeskEvent, deskStream, toJson } from "./events.ts";
import { explainOrder } from "./explain.ts";
import {
  BY,
  CAPITAL,
  CONFIG,
  DATA,
  JOURNAL,
  JSON_FLAG,
  LIMITS,
  REASON,
} from "./flags.ts";
import { BarHistory } from "./history.ts";
import {
  eventText,
  explanationRows,
  percent,
  problemRows,
  type Rows,
  reportRows,
  timeText,
} from "./render.ts";
import { replayDesk, replayStart } from "./replay.ts";
import { reportOf } from "./report.ts";
import { type LiveOptions, runAgentServer, runDesk } from "./run.ts";
import { demote, expectationOf, promote, type StageChange } from "./stage.ts";
import { readDeskState } from "./state.ts";
import {
  type DeskConfig,
  type Expectation,
  STAGES,
  type Stage,
} from "./types.ts";

// What comes from outside. The tests bring their own exchange and pipes.
export type DeskDeps = {
  readonly fetch: FetchLike;
  readonly WebSocket: SocketConstructor;
  readonly stdin: () => Readable;
  readonly stdout: () => Writable;
};

// What a replay without evidence compares with: the fees of the exchange, and
// the spread and impact the shipped study assumes. Nothing is earned.
const PLAIN_COSTS: CostModel = {
  takerFee: 0.00045,
  makerFee: 0.00015,
  halfSpread: 0.0002,
  impact: 0.01,
  funding: true,
};
const SYNTHETIC_SYMBOLS = ["BTC", "ETH", "SOL"];
const DEFAULT_WARMUP = 500;

function show(context: CommandContext, value: unknown, rows: Rows): void {
  if (context.boolean("json")) {
    context.stdout(`${printableJson(JSON.stringify(toJson(value)))}\n`);
    return;
  }
  const width = Math.max(0, ...rows.map(([name]) => printable(name).length));
  for (const [name, cell] of rows) {
    const line = `${printable(name).padEnd(width)}  ${printable(cell)}`;
    context.stdout(`${line.trimEnd()}\n`);
  }
}

function fileOf(context: CommandContext, name: string): string {
  return path.resolve(context.cwd, context.string(name) ?? "");
}

function configOf(context: CommandContext): Promise<DeskConfig> {
  const file = context.positionals[0] ?? "";
  return loadDeskConfig(path.resolve(context.cwd, file));
}

function capitalOf(context: CommandContext): Fixed {
  const capital = fixed(context.string("capital") ?? "100000");
  if (capital > 0n) return capital;
  throw new GauntletError("invalid-argument", "the capital is above zero");
}

async function withJournal<T>(
  context: CommandContext,
  access: "read" | "write",
  task: (journal: Journal, directory: string) => Promise<T>,
): Promise<T> {
  const directory = fileOf(context, "journal");
  const found = await stat(directory).catch(() => undefined);
  if (access === "read" && !found?.isDirectory()) {
    throw new GauntletError("not-found", `no journal at ${directory}`);
  }
  const journal = await openFileJournal(directory, {
    clock: context.clock,
    readOnly: access === "read",
  });
  try {
    return await task(journal, directory);
  } finally {
    await journal.close();
  }
}

function changeRows(change: StageChange): Rows {
  const { from, to, changed, problems } = change;
  if (changed) return [["stage", `${from} to ${to}`]];
  return [["stage", `stays at ${from}`], ...problemRows(problems)];
}

async function evidenceOf(context: CommandContext): Promise<Json | undefined> {
  if (context.string("evidence") === undefined) return undefined;
  const file = fileOf(context, "evidence");
  const text = await readFile(file, "utf8").catch((cause) => {
    throw new GauntletError("not-found", `cannot read ${file}`, { cause });
  });
  return parseJson(text);
}

const replayCommand: Command = {
  path: ["desk", "replay"],
  summary: "Run the desk over recorded or synthetic bars, at full speed.",
  detail:
    "The same data, seed, and files give the same last hash. The stage is the one asked for, because a replay sends nothing anywhere and proves nothing to a live desk.",
  positionals: [CONFIG],
  flags: [
    { ...DATA, required: false, describe: "a dataset to play" },
    {
      name: "synthetic",
      type: "number",
      value: "<bars>",
      describe:
        "play this many hours that a random process makes, no edge in them",
    },
    LIMITS,
    {
      ...JOURNAL,
      required: false,
      describe: "keep the records here, in a new directory",
    },
    {
      name: "evidence",
      type: "string",
      value: "<file>",
      describe: "a bundle with the cost model and the return to compare with",
    },
    {
      name: "stage",
      type: "string",
      choices: ["shadow", "paper"],
      describe: "default paper",
    },
    {
      name: "seed",
      type: "number",
      value: "<n>",
      describe: "default 1",
    },
    {
      name: "from",
      type: "number",
      value: "<bar>",
      describe: `the first bar that is played, default ${DEFAULT_WARMUP}`,
    },
    {
      name: "to",
      type: "number",
      value: "<bar>",
      describe: "the bar to stop before, default the end",
    },
    CAPITAL,
    JSON_FLAG,
  ],
  examples: [
    "gauntlet desk replay examples/desk/momentum.json --limits examples/desk/limits.json --synthetic 1000",
  ],
  async run(context) {
    const config = await configOf(context);
    const limits = await loadRiskConfig(fileOf(context, "limits"));
    const seed = context.number("seed") ?? 1;
    const data = replayData(context, seed);
    const from = context.number("from") ?? DEFAULT_WARMUP;
    const to =
      context.number("to") ??
      Math.max(...[...data.candles.values()].map((item) => item.length));
    const clock = new VirtualClock(replayStart(data, from));
    const evidence = await evidenceOf(context);
    const expectation: Expectation =
      evidence === undefined
        ? { costs: PLAIN_COSTS, returnPerBar: 0 }
        : expectationOf(readBundle(evidence));
    // Named after what goes in, so that the first hash does not depend on
    // the day.
    const id = `replay-${digest([config, data.manifest, seed]).slice(0, 16)}`;
    const journal = await replayJournal(context, clock, id);
    try {
      const result = await replayDesk({
        data,
        instruments: data.instruments,
        config,
        limits,
        journal,
        clock,
        by: "replay",
        seed,
        capital: capitalOf(context),
        from,
        to,
        start: {
          stage: (context.string("stage") ?? "paper") as Stage,
          expectation,
        },
        signal: context.signal,
      });
      const report = await reportOf(journal, config.name);
      const rows: Rows = [
        ["bars", String(result.bars)],
        ["records", String(result.head.seq)],
        ["head", result.head.hash],
        ...reportRows(report),
      ];
      show(context, { ...result, report }, rows);
      return EXIT.ok;
    } finally {
      await journal.close();
    }
  },
};

function replayData(context: CommandContext, seed: number): Dataset {
  const bars = context.number("synthetic");
  const recorded = context.string("data");
  if ((bars === undefined) === (recorded === undefined)) {
    throw new GauntletError(
      "invalid-argument",
      "a replay needs either --data or --synthetic",
    );
  }
  if (bars === undefined) return loadDataset(fileOf(context, "data"));
  return synthesize({
    process: {
      kind: "noise",
      volatility: 0.8,
      alpha: 0.05,
      beta: 0.9,
      degrees: 5,
    },
    seed,
    symbols: SYNTHETIC_SYMBOLS,
    bars,
    correlation: 0.5,
  }).dataset;
}

async function replayJournal(
  context: CommandContext,
  clock: VirtualClock,
  id: string,
): Promise<Journal> {
  if (context.string("journal") === undefined) {
    return memoryJournal({ clock, id });
  }
  const directory = fileOf(context, "journal");
  const journal = await openFileJournal(directory, {
    clock,
    id,
    sync: "interval",
  });
  if (journal.head().seq === 0) return journal;
  await journal.close();
  throw new GauntletError(
    "conflict",
    `${directory} has records already. A replay starts a journal`,
  );
}

const statusCommand: Command = {
  path: ["desk", "status"],
  summary: "Show the stage of a desk, its book, and what it waits for.",
  positionals: [CONFIG],
  flags: [JOURNAL, JSON_FLAG],
  async run(context) {
    const config = await configOf(context);
    const { name } = config;
    return withJournal(context, "read", async (journal) => {
      const stream = deskStream(name);
      if (journal.version(stream) === 0) {
        throw new GauntletError("not-found", `the journal has no ${stream}`);
      }
      const state = await readDeskState(journal, stream, config);
      const { drift, shadow, stage } = state;
      const ledger = await readLedger(journal, riskStream(name));
      const book = stage === "shadow" && shadow !== undefined ? shadow : ledger;
      const isAlive = Number.isFinite(state.lastBar);
      const value = {
        name,
        stage,
        since: Number.isFinite(state.since) ? state.since : undefined,
        lastBar: isAlive ? state.lastBar : undefined,
        cash: book.cash,
        positions: book.positions,
        unanswered: [...state.open.keys()],
        bars: drift?.bars,
        divergence: drift?.divergence,
        execution: drift?.execution,
        result: drift?.result,
      };
      const rows: [string, string][] = [
        ["desk", name],
        ["stage", `${stage} since ${timeText(state.since)}`],
        ["last bar", timeText(state.lastBar)],
        ["cash", formatFixed(book.cash)],
        ...[...book.positions].map(([symbol, size]): [string, string] => [
          `  ${symbol}`,
          formatFixed(size),
        ]),
        ["waits for", [...state.open.keys()].join(", ") || "nothing"],
      ];
      if (drift !== undefined) {
        const { bars, divergence, execution, result } = drift;
        rows.push(["watched", `${bars} bars`]);
        if (divergence !== undefined) {
          rows.push(["  divergence", `${percent(divergence)} a bar`]);
        }
        for (const [label, item] of [
          ["  execution", execution],
          ["  result", result],
        ] as const) {
          if (item === undefined) continue;
          const { value: mean, low, high } = item;
          rows.push([
            label,
            `${percent(mean)} a bar, between ${percent(low)} and ${percent(high)}`,
          ]);
        }
      }
      show(context, value, rows);
      return EXIT.ok;
    });
  },
};

const promoteCommand: Command = {
  path: ["desk", "promote"],
  summary: "Move a strategy one stage up, on evidence.",
  detail:
    "Exit code 1 means that it stays where it is, and the answer lists every reason. The desk must not be running: a journal has one writer.",
  positionals: [CONFIG],
  flags: [
    JOURNAL,
    {
      name: "evidence",
      type: "string",
      value: "<file>",
      describe: "the evidence bundle of the study",
      required: true,
    },
    BY,
    REASON,
    JSON_FLAG,
  ],
  async run(context) {
    const config = await configOf(context);
    const evidence = await evidenceOf(context);
    return withJournal(context, "write", async (journal) => {
      const change = await promote({
        journal,
        clock: context.clock,
        config,
        evidence,
        by: context.string("by") ?? "",
        reason: context.string("reason") ?? "",
      });
      show(context, change, changeRows(change));
      return change.changed ? EXIT.ok : EXIT.failed;
    });
  },
};

const demoteCommand: Command = {
  path: ["desk", "demote"],
  summary: "Move a strategy down. It needs a reason and no evidence.",
  detail:
    "The positions stay as they are. To close them, use the kill switch with a limits file that flattens.",
  positionals: [CONFIG],
  flags: [
    JOURNAL,
    {
      name: "to",
      type: "string",
      choices: STAGES.slice(0, -1),
      describe: "the stage to go down to",
      required: true,
    },
    BY,
    REASON,
    JSON_FLAG,
  ],
  async run(context) {
    const config = await configOf(context);
    return withJournal(context, "write", async (journal) => {
      const change = await demote({
        journal,
        clock: context.clock,
        config,
        to: context.string("to") as Stage,
        by: context.string("by") ?? "",
        reason: context.string("reason") ?? "",
      });
      show(context, change, changeRows(change));
      return EXIT.ok;
    });
  },
};

const explainCommand: Command = {
  path: ["desk", "explain"],
  summary: "Show how one order came to be and what it cost.",
  detail:
    "From the market data and the target, through the policy and every finding of the risk gate, to the fills. It takes the client id, the id of the venue, or the id an agent chose.",
  positionals: [
    { name: "order", describe: "the id of the order", required: true },
  ],
  flags: [
    JOURNAL,
    {
      name: "name",
      type: "string",
      value: "<desk>",
      describe: "look in the stream of this desk only",
    },
    JSON_FLAG,
  ],
  run: (context) =>
    withJournal(context, "read", async (journal) => {
      const id = context.positionals[0] ?? "";
      const found = await explainOrder(journal, id, context.string("name"));
      show(context, found, explanationRows(found));
      return EXIT.ok;
    }),
};

const reportCommand: Command = {
  path: ["desk", "report"],
  summary:
    "Show returns, costs, exposure, refusals, and expected against real.",
  positionals: [
    { name: "desk", describe: "the name of the desk", required: true },
  ],
  flags: [
    JOURNAL,
    {
      name: "since",
      type: "string",
      value: "<date>",
      describe: "leave out what was before, such as 2026-12-01",
    },
    JSON_FLAG,
  ],
  run: (context) =>
    withJournal(context, "read", async (journal) => {
      const since = context.string("since");
      const from = since === undefined ? undefined : Date.parse(since);
      if (Number.isNaN(from)) {
        throw new GauntletError("invalid-argument", `${since} is not a date`);
      }
      const report = await reportOf(
        journal,
        context.positionals[0] ?? "",
        from === undefined ? {} : { from },
      );
      show(context, report, reportRows(report));
      return EXIT.ok;
    }),
};

export function deskCommands(deps: DeskDeps): readonly Command[] {
  // What a live desk is made of, from the flags.
  const live = async (
    context: CommandContext,
    journal: Journal,
    directory: string,
  ): Promise<LiveOptions> => {
    const { clock, signal } = context;
    // Only for waits between tries and for the ids of records. Nothing that
    // is decided depends on it.
    const prng = new Prng(clock.now());
    const logger = createLogger({
      clock,
      write: (line) => context.stderr(`${line}\n`),
    });
    return {
      info: new HyperliquidInfo({
        fetch: deps.fetch,
        clock,
        prng: prng.fork("info"),
      }),
      stream: new MarketStream({
        WebSocket: deps.WebSocket,
        clock,
        prng: prng.fork("stream"),
        log: logger,
      }),
      clock,
      prng,
      journal,
      limits: await loadRiskConfig(fileOf(context, "limits")),
      history: new BarHistory(loadDataset(fileOf(context, "data"))),
      by: context.string("by") ?? "",
      capital: capitalOf(context),
      signal,
      killFile: killFileOf(directory),
      logger,
    };
  };

  const follow = (needs: Stage | undefined): Command["run"] =>
    async function run(context) {
      const config = await configOf(context);
      const { files } = loadDataset(fileOf(context, "data")).manifest;
      if (digest(files) !== config.dataset) {
        throw new GauntletError(
          "invalid-argument",
          `the data is not the dataset of the desk file: ${digest(files)} and ${config.dataset}`,
        );
      }
      return withJournal(context, "write", async (journal, directory) => {
        const stream = deskStream(config.name);
        const { stage } = await readDeskState(journal, stream, config);
        if (needs !== undefined && stage !== needs) {
          context.stderr(
            `the desk is at ${stage}, and this runs one at ${needs}\n`,
          );
          return EXIT.failed;
        }
        const options = await live(context, journal, directory);
        const stop = journal.subscribe((record) => {
          if (record.stream !== stream) return;
          const text = eventText(decodeDeskEvent(record));
          if (text === undefined) return;
          const line = `${new Date(record.ts).toISOString()}  ${text}`;
          context.stdout(`${printable(line)}\n`);
        });
        try {
          await runDesk({ ...options, config });
        } finally {
          stop();
        }
        return EXIT.ok;
      });
    };

  const flags = [JOURNAL, DATA, LIMITS, BY, CAPITAL];
  return [
    {
      path: ["desk", "run"],
      summary: "Run a strategy at its stage, on live quotes and on paper.",
      detail:
        "In research it only watches, in shadow it asks the gate and sends nothing, and in paper it trades at a paper venue. It reads public market data and has no way to send an order anywhere. It runs until it is stopped.",
      positionals: [CONFIG],
      flags,
      run: follow(undefined),
    },
    {
      path: ["desk", "paper"],
      summary: "Run a strategy that has reached the paper stage.",
      detail:
        "The same as desk run. It ends with exit code 1 when the strategy is at another stage.",
      positionals: [CONFIG],
      flags,
      run: follow("paper"),
    },
    replayCommand,
    statusCommand,
    promoteCommand,
    demoteCommand,
    explainCommand,
    reportCommand,
    {
      path: ["desk", "mcp"],
      summary: "Offer the desk to an agent as an MCP server over stdio.",
      detail:
        "Orders go through the policy and the risk gate to a paper venue on live quotes. There is no tool that releases the kill switch, changes a limit, or changes a stage.",
      positionals: [],
      flags: [
        {
          name: "name",
          type: "string",
          value: "<desk>",
          describe: "the name of the desk, default agents",
        },
        {
          name: "agent",
          type: "string",
          value: "<name>",
          describe: "who the agent is, for the policy and the journal",
          required: true,
        },
        {
          name: "session",
          type: "string",
          value: "<name>",
          describe:
            "another one for an agent that starts with an empty context, default main",
        },
        {
          name: "policy",
          type: "string",
          value: "<file>",
          describe: "the policy every call has to pass",
          required: true,
        },
        ...flags,
      ],
      examples: [
        "gauntlet desk mcp --agent scout --policy examples/desk/agents.policy --limits examples/desk/limits.json --data data/hyperliquid-1h --journal desk-journal --by ann",
      ],
      async run(context) {
        const file = fileOf(context, "policy");
        const loaded = loadPolicy(file, fileLoader());
        if (!loaded.ok) {
          const text = loaded.diagnostics.map(formatDiagnostic).join("");
          throw new GauntletError(
            "invalid-config",
            `the policy does not compile\n${text}`,
          );
        }
        return withJournal(context, "write", async (journal, directory) => {
          const options = await live(context, journal, directory);
          await runAgentServer({
            ...options,
            name: context.string("name") ?? "agents",
            policy: loaded.policy,
            caller: {
              principal: context.string("agent") ?? "",
              // The same after a restart. Whoever can start this again must
              // not get a clean session and new limits by it.
              session: `mcp-${context.string("session") ?? "main"}`,
            },
            input: deps.stdin(),
            output: deps.stdout(),
          });
          return EXIT.ok;
        });
      },
    },
  ];
}

export const commands: readonly Command[] = deskCommands({
  fetch: (url, init) => globalThis.fetch(url, init),
  WebSocket: globalThis.WebSocket,
  stdin: () => process.stdin,
  stdout: () => process.stdout,
});
