import path from "node:path";
import { type Command, type CommandContext, EXIT } from "../base/command.ts";
import { GauntletError } from "../base/errors.ts";
import { isoTime } from "../market/interval.ts";
import { printable, printableJson } from "../text.ts";
import {
  type Calibration,
  calibrate,
  SCENARIOS,
  type Scenario,
} from "./calibration.ts";
import {
  loadStudyData,
  openStudy,
  readBundles,
  withLedger,
  writeResults,
} from "./folder.ts";
import { DEFAULT_CUTS } from "./leakage.ts";
import { catchMistake, mistakes } from "./mistakes.ts";
import { failedGates, paramText } from "./report.ts";
import { runStudy, studyLeakage } from "./study.ts";
import { recordedLedger, trialLedger } from "./trials.ts";
import type { EvidenceBundle } from "./types.ts";
import { verifyBundles } from "./verify.ts";

const JSON_FLAG = {
  name: "json",
  type: "boolean",
  describe: "print one JSON object",
} as const;

const STUDY = {
  name: "study",
  describe: "the study, a JSON file",
  required: true,
} as const;

const RESULTS_FLAG = {
  name: "results",
  type: "string",
  value: "<dir>",
  describe: "directory of the results, default results beside the study",
} as const;

const MAX_SEEDS = 10_000;

function print(
  context: CommandContext,
  value: unknown,
  lines: readonly string[],
): void {
  context.stdout(
    context.boolean("json")
      ? `${printableJson(JSON.stringify(value))}\n`
      : `${lines.map((line) => printable(line)).join("\n")}\n`,
  );
}

function table(rows: readonly (readonly string[])[]): string[] {
  const widths = (rows[0] ?? []).map((_, column) =>
    Math.max(...rows.map((row) => (row[column] ?? "").length)),
  );
  return rows.map((row) =>
    row
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join("  ")
      .trimEnd(),
  );
}

function argument(context: CommandContext): string {
  return path.resolve(context.cwd, context.positionals[0] as string);
}

function resultsOf(context: CommandContext, standard: string): string {
  const given = context.string("results");
  return given === undefined ? standard : path.resolve(context.cwd, given);
}

function whole(
  context: CommandContext,
  flag: string,
  standard: number,
  most: number,
): number {
  const value = context.number(flag) ?? standard;
  if (!Number.isInteger(value) || value < 1 || value > most) {
    throw new GauntletError(
      "invalid-argument",
      `--${flag} is a whole number from 1 to ${most}`,
    );
  }
  return value;
}

function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function bundleRow(bundle: EvidenceBundle) {
  return {
    strategy: bundle.strategy,
    params: bundle.params,
    passed: bundle.passed,
    sharpe: bundle.metrics.sharpe ?? 0,
    trials: bundle.trials,
    failed: failedGates(bundle),
    digest: bundle.digest,
  };
}

function bundleLines(bundles: readonly EvidenceBundle[]): string[] {
  return table([
    ["strategy", "passed", "sharpe", "parameters", "failed gates"],
    ...bundles
      .map(bundleRow)
      .map((row) => [
        row.strategy,
        row.passed ? "yes" : "no",
        row.sharpe.toFixed(2),
        paramText(row.params),
        row.failed.join(", ") || "-",
      ]),
  ]);
}

const run: Command = {
  path: ["research", "run"],
  summary: "Run a study and write its evidence, tables, and report.",
  detail:
    "Every configuration goes into the trial ledger before anything is judged. The holdout is opened only for strategies that pass all other gates, and that is recorded. Exits 0 when a strategy passed and 1 when none did.",
  positionals: [STUDY],
  flags: [RESULTS_FLAG, JSON_FLAG],
  examples: ["gauntlet research run studies/hyperliquid-1h/study.json"],
  async run(context) {
    const folder = await openStudy(argument(context));
    const data = await loadStudyData(folder);
    const study = await withLedger(
      folder.ledger,
      { clock: context.clock, readOnly: false },
      (journal) =>
        runStudy({
          spec: folder.spec,
          data,
          ledger: trialLedger(journal),
          signal: context.signal,
        }),
    );
    const results = resultsOf(context, folder.results);
    const files = await writeResults(results, study);
    const passed = study.bundles.some((bundle) => bundle.passed);
    print(
      context,
      {
        study: folder.spec.name,
        passed,
        results,
        files,
        bundles: study.bundles.map(bundleRow),
      },
      [
        ...bundleLines(study.bundles),
        "",
        `${study.trials.length} configurations, ${study.bundles[0]?.trials} trials in the ledger`,
        `wrote ${results}`,
      ],
    );
    return passed ? EXIT.ok : EXIT.failed;
  },
};

const verify: Command = {
  path: ["research", "verify"],
  summary: "Compute the evidence of a study again from its data and compare.",
  detail:
    "Nothing is written. The trial count and the holdout openings are looked up in the ledger, or taken from the bundles with --without-ledger. Exits 1 when anything differs.",
  positionals: [STUDY],
  flags: [
    RESULTS_FLAG,
    {
      name: "without-ledger",
      type: "boolean",
      describe: "believe the trial count in the bundles",
    },
    JSON_FLAG,
  ],
  async run(context) {
    const folder = await openStudy(argument(context));
    const bundles = await readBundles(resultsOf(context, folder.results));
    const data = await loadStudyData(folder);
    const options = { spec: folder.spec, data, signal: context.signal };
    const checks = context.boolean("without-ledger")
      ? await verifyBundles(bundles, options)
      : await withLedger(
          folder.ledger,
          { clock: context.clock, readOnly: true },
          (journal) =>
            verifyBundles(bundles, {
              ...options,
              ledger: recordedLedger(journal),
            }),
        );
    const rows = checks.map((check, index) => ({
      strategy: (bundles[index] as EvidenceBundle).strategy,
      ...check,
    }));
    const ok = rows.every((row) => row.ok);
    print(context, { ok, bundles: rows }, [
      ...rows.flatMap((row) => [
        `${row.strategy}: ${row.ok ? "the same" : "differs"}`,
        ...row.problems.map((problem) => `  ${problem}`),
      ]),
    ]);
    return ok ? EXIT.ok : EXIT.failed;
  },
};

const report: Command = {
  path: ["research", "report"],
  summary: "Show what each gate said about the strategies of a study.",
  detail:
    "Reads the bundles and does not check them. For that there is research verify. Exits 1 when no strategy passed.",
  positionals: [
    {
      name: "results",
      describe: "the directory of the results",
      required: true,
    },
  ],
  flags: [
    {
      name: "strategy",
      type: "string",
      value: "<name>",
      describe: "only this strategy",
    },
    JSON_FLAG,
  ],
  async run(context) {
    const wanted = context.string("strategy");
    const bundles = (await readBundles(argument(context))).filter(
      ({ strategy }) => wanted === undefined || strategy === wanted,
    );
    if (bundles.length === 0) {
      throw new GauntletError("not-found", `no strategy ${wanted}`);
    }
    print(context, { bundles }, [
      ...bundleLines(bundles),
      ...bundles.flatMap(({ strategy, gates }) => [
        "",
        strategy,
        ...gates.flatMap((verdict) => [
          `  ${verdict.passed ? "pass" : "FAIL"}  ${verdict.gate}: ${typeof verdict.observed === "number" ? verdict.observed.toFixed(3) : verdict.observed}`,
          `        required: ${verdict.required}`,
          `        ${verdict.why}`,
        ]),
      ]),
    ]);
    return bundles.some((bundle) => bundle.passed) ? EXIT.ok : EXIT.failed;
  },
};

const leakage: Command = {
  path: ["research", "leakage"],
  summary: "Look for decisions that change when only the future does.",
  detail:
    "Runs every configuration of the study on histories that agree up to a bar and differ after it. Counts as no trial, because no return is looked at. Exits 1 when a decision changed.",
  positionals: [STUDY],
  flags: [
    {
      name: "cuts",
      type: "number",
      describe: `bars to alter the future after, default ${DEFAULT_CUTS}`,
    },
    JSON_FLAG,
  ],
  async run(context) {
    const cuts = whole(context, "cuts", DEFAULT_CUTS, 1000);
    const folder = await openStudy(argument(context));
    const data = await loadStudyData(folder);
    const rows = studyLeakage(
      { spec: folder.spec, data, signal: context.signal },
      cuts,
    );
    const clean = rows.every((row) => row.report.clean);
    print(
      context,
      { clean, configurations: rows },
      table([
        ["strategy", "clean", "decisions", "parameters", "first leak"],
        ...rows.map(({ strategy, params, report: found }) => {
          const [first] = found.leaks;
          return [
            strategy,
            found.clean ? "yes" : "NO",
            String(found.compared),
            paramText(params),
            first
              ? (first.error ??
                `bar ${first.bar} ${first.symbol}, altered after ${first.cut}`)
              : "-",
          ];
        }),
      ]),
    );
    return clean ? EXIT.ok : EXIT.failed;
  },
};

export function calibrationLines(rows: readonly Calibration[]): string[] {
  return table([
    ["market", "studies", "passed", "rate", "95% interval", "tempting"],
    ...rows.map((row) => [
      row.scenario,
      String(row.studies),
      String(row.passed),
      percent(row.rate),
      `${percent(row.low)} to ${percent(row.high)}`,
      percent(row.tempting / row.studies),
    ]),
  ]);
}

const calibrateCommand: Command = {
  path: ["research", "calibrate"],
  summary: "Measure how often the gates are wrong on markets of known truth.",
  detail:
    "On noise nothing should pass. On markets with a planted effect it should. With --mistakes, classic mistakes are planted and the gate that is there for each has to catch it. Exits 1 when the rate on a market without an effect is above --allow, or when a mistake got through.",
  flags: [
    {
      name: "scenario",
      type: "list",
      value: "<a,b>",
      describe: `default all: ${SCENARIOS.map((item) => item.name).join(", ")}`,
    },
    { name: "seeds", type: "number", describe: "markets of each, default 20" },
    {
      name: "allow",
      type: "number",
      describe: "highest false positive rate, default 0.05",
    },
    {
      name: "mistakes",
      type: "boolean",
      describe: "plant mistakes instead",
    },
    JSON_FLAG,
  ],
  async run(context) {
    const seeds = whole(context, "seeds", 20, MAX_SEEDS);
    const { signal } = context;
    if (context.boolean("mistakes")) {
      const rows = [];
      for (const item of mistakes()) {
        rows.push(await catchMistake(item, { seeds, signal }));
      }
      print(
        context,
        { mistakes: rows },
        table([
          ["mistake", "gate", "caught", "rejected", "median sharpe"],
          ...rows.map((row) => [
            row.mistake,
            row.gate,
            `${row.caught} of ${row.studies}`,
            `${row.rejected} of ${row.studies}`,
            row.medianSharpe.toFixed(2),
          ]),
        ]),
      );
      return rows.every((row) => row.rejected === row.studies)
        ? EXIT.ok
        : EXIT.failed;
    }
    const allow = context.number("allow") ?? 0.05;
    const wanted = context.list("scenario");
    const chosen =
      wanted.length === 0 ? SCENARIOS : wanted.map((name) => scenario(name));
    const rows: Calibration[] = [];
    for (const item of chosen) {
      rows.push(await calibrate(item, { seeds, signal }));
    }
    print(context, { scenarios: rows }, calibrationLines(rows));
    return rows.some((row) => !row.edge && row.rate > allow)
      ? EXIT.failed
      : EXIT.ok;
  },
};

function scenario(name: string): Scenario {
  const found = SCENARIOS.find((item) => item.name === name);
  if (!found) {
    throw new GauntletError("invalid-argument", `no scenario ${name}`);
  }
  return found;
}

const trials: Command = {
  path: ["research", "trials"],
  summary: "List what was tried and which holdouts were opened.",
  positionals: [
    {
      name: "ledger",
      describe: "the directory of the trial ledger",
      required: true,
    },
  ],
  flags: [JSON_FLAG],
  async run(context) {
    const { tried, looks } = await withLedger(
      argument(context),
      { clock: context.clock, readOnly: true },
      async (journal) => {
        const ledger = trialLedger(journal);
        return { tried: await ledger.trials(), looks: await ledger.looks() };
      },
    );
    print(context, { count: tried.length, trials: tried, holdouts: looks }, [
      ...table([
        ["trial", "strategy", "sharpe", "bars", "dataset", "parameters"],
        ...tried.map((trial, index) => [
          String(index + 1),
          trial.strategy,
          trial.sharpe.toFixed(2),
          String(trial.bars),
          trial.dataset.slice(0, 12),
          paramText(trial.params),
        ]),
      ]),
      "",
      looks.length === 0 ? "no holdout was opened" : "holdouts opened:",
      ...looks.map(
        (look) =>
          `  ${look.name} ${isoTime(look.from)} to ${isoTime(look.to)} by study ${look.study.slice(0, 12)}`,
      ),
    ]);
    return EXIT.ok;
  },
};

export const commands: readonly Command[] = [
  run,
  verify,
  report,
  leakage,
  calibrateCommand,
  trials,
];
