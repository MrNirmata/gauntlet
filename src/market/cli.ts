import { mkdir } from "node:fs/promises";
import path from "node:path";
import { type Command, type CommandContext, EXIT } from "../base/command.ts";
import { GauntletError, isGauntletError } from "../base/errors.ts";
import { lockFile } from "../base/files.ts";
import { type Fixed, fixed, formatFixed } from "../base/fixed.ts";
import { Prng } from "../base/prng.ts";
import { printable, printableJson } from "../text.ts";
import { OrderBook, type Sweep } from "./book.ts";
import {
  type Dataset,
  loadDataset,
  type MergeReport,
  mergeDataset,
  refuseDataset,
  writeDataset,
} from "./dataset.ts";
import {
  type Download,
  downloadDataset,
  type MissingRange,
} from "./history.ts";
import { type FetchLike, HyperliquidInfo, MAX_CANDLES } from "./info.ts";
import {
  CANDLE_INTERVALS,
  intervalMs,
  isoTime,
  parseInterval,
} from "./interval.ts";
import { checkDataset, DEFAULT_QUALITY } from "./quality.ts";
import { candleAt } from "./series.ts";
import { type Process, synthesize } from "./synth.ts";

const JSON_FLAG = {
  name: "json",
  type: "boolean",
  describe: "print one JSON object",
} as const;

const DIR = {
  name: "dir",
  describe: "the directory of the dataset",
  required: true,
} as const;

// The network is passed in here, so that a test runs the commands against
// recorded answers.
export function marketCommands(options: {
  readonly fetch: FetchLike;
}): readonly Command[] {
  const client = (context: CommandContext): HyperliquidInfo =>
    new HyperliquidInfo({
      fetch: options.fetch,
      clock: context.clock,
      // For the jitter between retries and nothing else.
      prng: new Prng(context.clock.now()),
      onRetry: (attempt, waitMs, error) =>
        context.stderr(
          `attempt ${attempt} failed: ${printable(error.message)}. next one in ${Math.round(waitMs)}ms\n`,
        ),
    });
  return [
    fetchCommand(client),
    verifyCommand,
    showCommand,
    qualityCommand,
    synthCommand,
    bookCommand(client),
  ];
}

function print(
  context: CommandContext,
  value: unknown,
  lines: readonly string[],
): void {
  if (context.boolean("json")) {
    context.stdout(`${printableJson(JSON.stringify(value))}\n`);
  } else {
    context.stdout(`${lines.map((line) => printable(line)).join("\n")}\n`);
  }
}

// The first column to the left, the others to the right.
function table(rows: readonly (readonly string[])[]): string[] {
  const widths = (rows[0] ?? []).map((_, column) =>
    Math.max(...rows.map((row) => (row[column] ?? "").length)),
  );
  return rows.map((row) =>
    row
      .map((cell, column) => {
        const width = widths[column] ?? 0;
        return column === 0 ? cell.padEnd(width) : cell.padStart(width);
      })
      .join("  ")
      .trimEnd(),
  );
}

function usage(message: string): GauntletError {
  return new GauntletError("invalid-argument", message);
}

function directory(context: CommandContext): string {
  return path.resolve(context.cwd, context.positionals[0] as string);
}

function readTime(context: CommandContext, flag: string): number | undefined {
  const text = context.string(flag);
  if (text === undefined) return undefined;
  const form = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?Z)?$/;
  const time = form.test(text) ? Date.parse(text) : Number.NaN;
  if (Number.isNaN(time)) {
    throw usage(
      `--${flag} is a UTC time such as 2026-06-01 or 2026-06-01T12:00Z`,
    );
  }
  return time;
}

function readInterval(context: CommandContext) {
  return parseInterval(context.string("interval") ?? "1h");
}

function summary(dataset: Dataset) {
  const { manifest } = dataset;
  return {
    name: manifest.name,
    source: manifest.source,
    synthetic: manifest.synthetic ?? null,
    from: isoTime(manifest.from),
    to: isoTime(manifest.to),
    intervalMs: manifest.intervalMs,
    rows: manifest.rows,
    fetchedAt:
      manifest.fetchedAt === undefined ? null : isoTime(manifest.fetchedAt),
    symbols: manifest.symbols.map((symbol) => {
      const candles = dataset.candles.get(symbol);
      return {
        symbol,
        candles: candles?.length ?? 0,
        funding: dataset.funding.get(symbol)?.length ?? 0,
        trades: dataset.trades.get(symbol)?.length ?? 0,
        lastClose: candles?.close.at(-1) ?? null,
      };
    }),
  };
}

function summaryLines(dataset: Dataset): string[] {
  const { symbols, ...head } = summary(dataset);
  const origin = head.synthetic;
  return [
    `${head.name}, ${origin ? `synthetic: ${origin.generator}, seed ${origin.seed}` : head.source}`,
    `${head.from} to ${head.to}, ${head.intervalMs / 60_000} minute candles, ${head.rows} rows`,
    ...(head.fetchedAt === null ? [] : [`fetched ${head.fetchedAt}`]),
    ...(origin
      ? [
          `truth: ${Object.entries(origin.truth)
            .map(([key, value]) => `${key} ${value}`)
            .join(", ")}`,
        ]
      : []),
    "",
    ...table([
      ["symbol", "candles", "funding", "trades", "last close"],
      ...symbols.map((row) => [
        row.symbol,
        String(row.candles),
        String(row.funding),
        String(row.trades),
        row.lastClose === null ? "-" : String(row.lastClose),
      ]),
    ]),
  ];
}

type Client = (context: CommandContext) => HyperliquidInfo;

function fetchCommand(client: Client): Command {
  return {
    path: ["data", "fetch"],
    summary: "Download closed candles and funding from Hyperliquid.",
    detail:
      "Only the 5000 most recent candles of an interval are served. What was asked for and is not there is listed. With --merge a candle that is stored already is never changed: one that differs is reported and the exit code is 1.",
    flags: [
      {
        name: "out",
        type: "string",
        value: "<dir>",
        describe: "where the dataset goes",
        required: true,
      },
      {
        name: "symbols",
        type: "list",
        value: "<a,b>",
        describe: "perps, such as BTC,ETH",
        required: true,
      },
      {
        name: "interval",
        type: "string",
        describe: "candle interval, 1h by default",
        choices: CANDLE_INTERVALS,
      },
      {
        name: "from",
        type: "string",
        value: "<time>",
        describe: "first candle, by default as far back as is served",
      },
      {
        name: "to",
        type: "string",
        value: "<time>",
        describe: "end, by default now",
      },
      {
        name: "name",
        type: "string",
        describe: "name in the manifest, by default the directory's",
      },
      {
        name: "merge",
        type: "boolean",
        describe: "add to the dataset that is there",
      },
      JSON_FLAG,
    ],
    examples: [
      "gauntlet data fetch --symbols BTC,ETH --out data/mine",
      "gauntlet data fetch --symbols BTC,ETH --out data/mine --merge",
    ],
    async run(context) {
      const out = path.resolve(context.cwd, context.string("out") as string);
      const interval = readInterval(context);
      const symbols = [...new Set(context.list("symbols"))];
      const step = intervalMs(interval);
      const to = readTime(context, "to") ?? context.clock.now();
      const served = Math.floor(to / step) * step - (MAX_CANDLES - 1) * step;
      const from = readTime(context, "from") ?? Math.max(0, served);
      if (from >= to) throw usage("--from is not before --to");
      const merge = context.boolean("merge");
      // Two fetches at once would each take the other's files for leftovers.
      await mkdir(path.dirname(out), { recursive: true });
      const lock = await lockFile(`${out}.lock`, context.clock);
      let download: Download;
      let report: readonly MergeReport[] = [];
      let dataset: Dataset;
      try {
        // Whether there is one, before minutes of downloading and not after.
        if (merge) loadDataset(out);
        else refuseDataset(out);
        download = await downloadDataset(
          client(context),
          {
            name: context.string("name") ?? path.basename(out),
            symbols,
            interval,
            range: { from, to },
            onSymbol: (symbol) => context.stderr(`${printable(symbol)}\n`),
          },
          context.signal,
        );
        if (merge) {
          ({ dataset, report } = mergeDataset(out, download.input));
        } else {
          dataset = writeDataset(out, download.input);
        }
      } finally {
        await lock.release();
      }
      const { candles, funding } = download;
      const missing = [
        ...candles.map((item) => ({ ...item, series: "candles" })),
        ...funding.map((item) => ({ ...item, series: "funding" })),
      ].flatMap(({ symbol, series, missing: ranges }) =>
        ranges.map((range) => ({ symbol, series, ...describe(range) })),
      );
      const conflicts = report.flatMap((item) =>
        item.conflicts.map((conflict) => ({
          ...conflict,
          series: item.kind,
          t: isoTime(conflict.t),
        })),
      );
      const added = report.reduce((total, item) => total + item.added, 0);
      print(
        context,
        {
          ...summary(dataset),
          missing,
          conflicts,
          added: report.length > 0 ? added : dataset.manifest.rows,
        },
        [
          ...summaryLines(dataset),
          ...(report.length > 0 ? ["", `added ${added} rows`] : []),
          ...(missing.length > 0 ? ["", "asked for and not served:"] : []),
          ...missing.map(
            (item) =>
              `  ${item.symbol} ${item.series}: ${item.rows} from ${item.from} to ${item.to}, ${item.reason}`,
          ),
          ...(conflicts.length > 0
            ? ["", "stored and served rows differ, the stored ones were kept:"]
            : []),
          ...conflicts.map(
            (item) =>
              `  ${item.symbol} ${item.series} ${item.t}: ${item.field} is ${item.stored}, served ${item.incoming}`,
          ),
        ],
      );
      return conflicts.length > 0 ? EXIT.failed : EXIT.ok;
    },
  };
}

function describe({ from, to, rows, reason }: MissingRange) {
  return { from: isoTime(from), to: isoTime(to), rows, reason };
}

const verifyCommand: Command = {
  path: ["data", "verify"],
  summary: "Check every file of a dataset against its manifest.",
  detail:
    "Reads all of it: digests, block checksums, order, and the time range. Exit code 1 when something does not match.",
  positionals: [DIR],
  flags: [JSON_FLAG],
  async run(context) {
    try {
      const { manifest } = loadDataset(directory(context));
      const files = Object.keys(manifest.files).length;
      print(
        context,
        { ok: true, name: manifest.name, files, rows: manifest.rows },
        [
          `${manifest.name}: ${files} files, ${manifest.rows} rows, all as the manifest says`,
        ],
      );
      return EXIT.ok;
    } catch (error) {
      if (!isGauntletError(error, "corrupt")) throw error;
      print(context, { ok: false, problem: error.message }, [error.message]);
      return EXIT.failed;
    }
  },
};

const DEFAULT_TAIL = 10;

const showCommand: Command = {
  path: ["data", "show"],
  summary: "Say what a dataset holds, or print the last candles of one symbol.",
  positionals: [DIR],
  flags: [
    {
      name: "symbol",
      type: "string",
      describe: "print candles of this symbol",
    },
    {
      name: "tail",
      type: "number",
      describe: `how many, ${DEFAULT_TAIL} by default`,
    },
    JSON_FLAG,
  ],
  async run(context) {
    const dataset = loadDataset(directory(context));
    const symbol = context.string("symbol");
    const tail = context.number("tail") ?? DEFAULT_TAIL;
    if (!Number.isInteger(tail) || tail < 1) {
      throw usage("--tail is a whole number of 1 or more");
    }
    if (symbol === undefined) {
      if (context.number("tail") !== undefined) {
        throw usage("--tail goes with --symbol");
      }
      print(context, summary(dataset), summaryLines(dataset));
      return EXIT.ok;
    }
    const series = dataset.candles.get(symbol);
    if (series === undefined) {
      throw new GauntletError("not-found", `no candles of ${symbol}`);
    }
    const count = Math.min(tail, series.length);
    const candles = Array.from({ length: count }, (_, index) => {
      const candle = candleAt(series, series.length - count + index);
      return { ...candle, t: isoTime(candle.t) };
    });
    print(context, { symbol, candles }, [
      ...table([
        ["open time", "open", "high", "low", "close", "volume", "trades"],
        ...candles.map((candle) => Object.values(candle).map(String)),
      ]),
    ]);
    return EXIT.ok;
  },
};

const qualityCommand: Command = {
  path: ["data", "quality"],
  summary: "Look for gaps, impossible candles, outliers, and bad funding.",
  detail:
    "Errors are rows that contradict themselves or the exchange's rules, and give exit code 1. Warnings can be true.",
  positionals: [DIR],
  flags: [
    {
      name: "zero-run",
      type: "number",
      describe: `candles in a row without a trade, ${DEFAULT_QUALITY.zeroVolumeRun} by default`,
    },
    {
      name: "outlier-z",
      type: "number",
      describe: `deviations from the median for an outlier, ${DEFAULT_QUALITY.outlierZ} by default`,
    },
    JSON_FLAG,
  ],
  async run(context) {
    const zeroVolumeRun =
      context.number("zero-run") ?? DEFAULT_QUALITY.zeroVolumeRun;
    const outlierZ = context.number("outlier-z") ?? DEFAULT_QUALITY.outlierZ;
    if (!Number.isInteger(zeroVolumeRun) || zeroVolumeRun < 1) {
      throw usage("--zero-run is a whole number of 1 or more");
    }
    if (outlierZ <= 0) throw usage("--outlier-z is above zero");
    const report = checkDataset(loadDataset(directory(context)), {
      zeroVolumeRun,
      outlierZ,
    });
    const issues = report.issues.map((issue) => ({
      ...issue,
      at: issue.at.map(isoTime),
    }));
    print(context, { ...report, issues }, [
      `${report.rows} rows, ${issues.length === 0 ? "nothing found" : `${issues.length} findings`}`,
      ...issues.map(
        (issue) =>
          `${issue.severity.padEnd(7)}  ${issue.symbol} ${issue.series}  ${issue.check} x${issue.count}: ${issue.detail}, first at ${issue.at[0]}`,
      ),
    ]);
    return report.ok ? EXIT.ok : EXIT.failed;
  },
};

// Close to an hourly major. They are where --set starts from.
const PRESETS: {
  readonly [K in Process["kind"]]: Extract<Process, { kind: K }>;
} = {
  gbm: { kind: "gbm", drift: 0, volatility: 0.6 },
  jump: {
    kind: "jump",
    drift: 0,
    volatility: 0.5,
    jumpsPerYear: 50,
    jumpMean: -0.01,
    jumpDeviation: 0.03,
  },
  garch: {
    kind: "garch",
    drift: 0,
    volatility: 0.6,
    alpha: 0.08,
    beta: 0.9,
    degrees: 5,
  },
  regime: {
    kind: "regime",
    regimes: [
      { drift: 0.6, volatility: 0.4, meanBars: 500 },
      { drift: -0.9, volatility: 1, meanBars: 150 },
    ],
  },
  ou: { kind: "ou", volatility: 0.6, halfLifeBars: 48 },
  momentum: { kind: "momentum", volatility: 0.6, lookback: 24, sharpe: 1 },
  noise: {
    kind: "noise",
    volatility: 0.6,
    alpha: 0.08,
    beta: 0.9,
    degrees: 5,
  },
};

function readProcess(kind: string, settings: readonly string[]): Process {
  const preset = PRESETS[kind as Process["kind"]];
  const changes: Record<string, number> = {};
  for (const setting of settings) {
    const [name = "", text = ""] = setting.split("=", 2);
    const value = Number(text);
    if (preset.kind === "regime") {
      throw usage("the regimes of a switching market are set in code only");
    }
    if (name === "kind" || !Object.hasOwn(preset, name)) {
      const names = Object.keys(preset).filter((key) => key !== "kind");
      throw usage(`--set for ${kind} is one of ${names.join(", ")}`);
    }
    if (text.trim() === "" || !Number.isFinite(value)) {
      throw usage(`--set ${name} needs a number`);
    }
    changes[name] = value;
  }
  return { ...preset, ...changes };
}

const synthCommand: Command = {
  path: ["data", "synth"],
  summary: "Make a dataset whose answer is known.",
  detail:
    "The manifest says that it is synthetic, how it was made, and what a study of it should find. noise has no edge in it. momentum has a weak one of known Sharpe ratio.",
  flags: [
    {
      name: "process",
      type: "string",
      describe: "how prices move",
      required: true,
      choices: Object.keys(PRESETS),
    },
    {
      name: "out",
      type: "string",
      value: "<dir>",
      describe: "where the dataset goes",
      required: true,
    },
    { name: "seed", type: "number", describe: "1 by default" },
    {
      name: "symbols",
      type: "list",
      value: "<a,b>",
      describe: "SYN by default",
    },
    { name: "bars", type: "number", describe: "8760 by default" },
    {
      name: "interval",
      type: "string",
      describe: "1h by default",
      choices: CANDLE_INTERVALS,
    },
    {
      name: "correlation",
      type: "number",
      describe: "of every pair, 0 by default",
    },
    {
      name: "set",
      type: "list",
      value: "<name=number>",
      describe: "change a parameter of the process",
    },
    JSON_FLAG,
  ],
  examples: [
    "gauntlet data synth --process momentum --set sharpe=1.5,lookback=48 --out /tmp/planted",
  ],
  async run(context) {
    const out = path.resolve(context.cwd, context.string("out") as string);
    const symbols = context.list("symbols");
    const correlation = context.number("correlation");
    const { input } = synthesize({
      process: readProcess(
        context.string("process") as string,
        context.list("set"),
      ),
      seed: context.number("seed") ?? 1,
      symbols: symbols.length > 0 ? symbols : ["SYN"],
      bars: context.number("bars") ?? 8760,
      intervalMs: intervalMs(readInterval(context)),
      ...(correlation === undefined ? {} : { correlation }),
    });
    const dataset = writeDataset(out, input);
    print(context, summary(dataset), summaryLines(dataset));
    return EXIT.ok;
  },
};

const DEFAULT_LEVELS = 5;

function bookCommand(client: Client): Command {
  return {
    path: ["data", "book"],
    summary:
      "Print the live order book of one perp and what a taker would pay.",
    positionals: [
      { name: "symbol", describe: "a perp, such as BTC", required: true },
    ],
    flags: [
      {
        name: "levels",
        type: "number",
        describe: `levels a side, ${DEFAULT_LEVELS} by default, 20 at most`,
      },
      {
        name: "size",
        type: "string",
        value: "<size>",
        describe: "also price a market order of this size",
      },
      JSON_FLAG,
    ],
    async run(context) {
      const symbol = context.positionals[0] as string;
      const levels = context.number("levels") ?? DEFAULT_LEVELS;
      if (!Number.isInteger(levels) || levels < 1 || levels > 20) {
        throw usage("--levels is 1 to 20");
      }
      const text = context.string("size");
      const size = text === undefined ? undefined : fixed(text);
      if (size !== undefined && size <= 0n) throw usage("--size is above zero");
      const book = new OrderBook(symbol);
      book.applySnapshot(await client(context).book(symbol, context.signal));
      const shown = book.snapshot(levels);
      const level = ({ price, size: held }: { price: Fixed; size: Fixed }) => ({
        price: formatFixed(price),
        size: formatFixed(held),
      });
      const sweep = (side: "buy" | "sell") =>
        size === undefined ? undefined : describeSweep(book.sweep(side, size));
      const result = {
        symbol,
        t: isoTime(shown.t),
        state: book.state(),
        mid: book.mid() ?? null,
        microprice: book.microprice() ?? null,
        imbalance: book.imbalance(levels) ?? null,
        bids: shown.bids.map(level),
        asks: shown.asks.map(level),
        ...(size === undefined
          ? {}
          : { buy: sweep("buy"), sell: sweep("sell") }),
      };
      print(context, result, [
        `${symbol} at ${result.t}, ${result.state}`,
        `mid ${result.mid ?? "-"}, microprice ${result.microprice?.toFixed(6) ?? "-"}, imbalance ${result.imbalance?.toFixed(3) ?? "-"} over ${levels} levels`,
        "",
        ...table([
          ["side", "price", "size"],
          ...result.asks
            .toReversed()
            .map((row) => ["ask", row.price, row.size]),
          ...result.bids.map((row) => ["bid", row.price, row.size]),
        ]),
        ...(["buy", "sell"] as const).flatMap((side) => {
          const cost = result[side];
          if (cost === undefined) return [];
          const short = cost.complete ? "" : ", all that is shown of the book";
          return [
            "",
            `${side} ${cost.filled}: average ${cost.average ?? "-"}, worst ${cost.worst ?? "-"}, ${cost.levels} ${cost.levels === 1 ? "level" : "levels"}${short}`,
          ];
        }),
      ]);
      return EXIT.ok;

      function describeSweep(result: Sweep) {
        return {
          filled: formatFixed(result.filled),
          complete: result.filled === size,
          average:
            result.average === undefined ? null : formatFixed(result.average),
          worst: result.worst === undefined ? null : formatFixed(result.worst),
          levels: result.levels,
        };
      }
    },
  };
}

export const commands: readonly Command[] = marketCommands({
  fetch: (url, init) => globalThis.fetch(url, init),
});
