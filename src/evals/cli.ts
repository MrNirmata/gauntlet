import path from "node:path";
import {
  type Command,
  type CommandContext,
  EXIT,
  type Flag,
} from "../base/command.ts";
import { GauntletError } from "../base/errors.ts";
import { atomicWriteFile } from "../base/files.ts";
import { Prng } from "../base/prng.ts";
import { openFileJournal } from "../journal/index.ts";
import type { Journal } from "../journal/types.ts";
import {
  bundledPrices,
  costFrom,
  type ModelClient,
  type ModelSpec,
  modelFromConfig,
  RecordingModel,
  ReplayModel,
  resilientClient,
} from "../models/index.ts";
import { printable, printableJson } from "../text.ts";
import { auditSuite } from "./audit.ts";
import { compareReports } from "./compare.ts";
import { evalIds, readEval } from "./eval-log.ts";
import { GATE_EXIT, judgeGate, readGate } from "./gate.ts";
import { formatHtml } from "./html.ts";
import {
  brief,
  comparisonLines,
  formatJUnit,
  formatMarkdown,
  formatText,
  gateText,
  table,
  toJson,
  type View,
} from "./render.ts";
import { formatReport, type Report, readReport } from "./report.ts";
import { MAX_CONCURRENCY, runEval } from "./runner.ts";
import { type Subject, scriptedSubject } from "./subject.ts";
import { commandSubject } from "./subject-command.ts";
import {
  loadAgent,
  type RuntimeSubjectOptions,
  runtimeSubject,
} from "./subject-runtime.ts";
import { type EvalSuite, loadSuite, SHIPPED_SUITES } from "./suite.ts";

const JSON_FLAG: Flag = {
  name: "json",
  type: "boolean",
  describe: "print one JSON object",
};
const SUITE = {
  name: "suite",
  describe: `${SHIPPED_SUITES.join(", ")}, or the path of a .json, .js, or .ts file`,
  required: true,
} as const;
const LEVEL: Flag = {
  name: "level",
  type: "number",
  value: "<share>",
  describe: "of every interval, 0.95 when left out",
};
const JOURNAL: Flag = {
  name: "journal",
  type: "string",
  value: "<dir>",
  describe: "the journal that holds the eval",
};

function printJson(context: CommandContext, value: unknown): void {
  context.stdout(`${printableJson(JSON.stringify(value, null, 2))}\n`);
}

function usage(message: string): GauntletError {
  return new GauntletError("invalid-argument", message);
}

const resolve = (context: CommandContext, file: string): string =>
  path.resolve(context.cwd, file);

function levelOf(context: CommandContext): number | undefined {
  const level = context.number("level");
  if (level !== undefined && !(level >= 0.5 && level < 1)) {
    throw usage("--level is a share from 0.5 to 1, such as 0.95");
  }
  return level;
}

function modelClient(
  context: CommandContext,
  spec: string | ModelSpec,
): ModelClient {
  return resilientClient(
    modelFromConfig(spec, context.env, {
      fetch: globalThis.fetch,
      clock: context.clock,
    }),
    // Only for the jitter between retries.
    { clock: context.clock, prng: new Prng(context.clock.now()) },
  );
}

const suiteOf = (context: CommandContext): Promise<EvalSuite> =>
  loadSuite(context.positionals[0] as string, {
    cwd: context.cwd,
    clock: context.clock,
    model: (spec) => modelClient(context, spec),
  });

const SUBJECTS =
  "give one subject: --agent <file>, --reference, or a command after --";

// Everything that can be wrong with the command line is found before a journal
// is opened, and an agent wants the journal, to keep its runs there.
type SubjectMaker = (journal: Journal | undefined) => Subject;

async function subjectOf(
  context: CommandContext,
  suite: EvalSuite,
): Promise<SubjectMaker> {
  const agent = context.string("agent");
  const reference = context.boolean("reference");
  const [command, ...args] = context.rest;
  const given = [agent !== undefined, reference, command !== undefined];
  if (given.filter(Boolean).length !== 1) throw usage(SUBJECTS);
  if (agent === undefined) {
    for (const name of ["model", "record", "replay"]) {
      if (context.string(name) !== undefined) {
        throw usage(`--${name} goes with --agent`);
      }
    }
  }
  if (command !== undefined) {
    const subject = commandSubject({
      name: context.string("name") ?? path.basename(args.at(-1) ?? command),
      command,
      args,
      cwd: context.cwd,
      env: context.env,
      passEnv: context.list("pass-env"),
    });
    return () => subject;
  }
  if (reference) {
    const tasks = new Map(suite.tasks.map((task) => [task.id, task]));
    const subject = scriptedSubject("reference", ({ task }) => {
      const script = tasks.get(task)?.reference;
      if (script) return script;
      throw new GauntletError("not-found", `${task} has no reference script`);
    });
    return () => subject;
  }
  return agentSubject(context, agent as string);
}

async function agentSubject(
  context: CommandContext,
  file: string,
): Promise<SubjectMaker> {
  const loaded = await loadAgent(resolve(context, file));
  const given = context.string("model") ?? loaded.definition.model;
  if (given === undefined) {
    throw usage(`${file} names no model. Give one with --model`);
  }
  const spec = given as string | ModelSpec;
  const id = typeof spec === "string" ? spec : spec.model;
  const { model: _, ...settings } =
    typeof spec === "string" ? { model: id } : spec;
  const record = context.string("record");
  const replay = context.string("replay");
  if (record !== undefined && replay !== undefined) {
    throw usage("--record and --replay do not go together");
  }
  // One client for all trials, so that its limits hold for all of them.
  const live = replay === undefined ? modelClient(context, spec) : undefined;
  const slash = id.indexOf("/");
  const { baseUrl, extraBody } = settings as Partial<ModelSpec>;
  // The list price is the one of the provider's own address and defaults.
  const priced = baseUrl === undefined && extraBody === undefined;
  const cost = costFrom(bundledPrices, id.slice(0, slash), id.slice(slash + 1));
  const secrets = secretsOf(context, spec);
  const options: RuntimeSubjectOptions = {
    agent: loaded,
    model: id,
    modelSettings: { ...settings },
    client: ({ task, trial }) => {
      // Cassettes of their own keep two trials that ask the same from taking
      // each other's answers.
      const own = (dir: string): string =>
        path.join(resolve(context, dir), task, String(trial));
      if (!live) {
        return new ReplayModel({
          id,
          dir: own(replay as string),
          ...(priced ? { cost } : {}),
        });
      }
      return record === undefined
        ? live
        : new RecordingModel(live, { dir: own(record), secrets });
    },
  };
  return (journal) =>
    runtimeSubject({ ...options, ...(journal ? { journal } : {}) });
}

function secretsOf(
  { env }: CommandContext,
  spec: string | ModelSpec,
): readonly string[] {
  const named = typeof spec === "string" ? undefined : spec.apiKeyEnv;
  return [named ?? "", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"].flatMap(
    (name) => env[name] || [],
  );
}

const run: Command = {
  path: ["eval", "run"],
  summary: "Run a suite against an agent.",
  detail:
    "Every trial gets a new world. With --journal an eval that was killed goes on where it stopped when the same command is given again. Without it nothing is kept but the report.",
  positionals: [SUITE],
  flags: [
    {
      name: "agent",
      type: "string",
      value: "<file>",
      describe: "a JSON file that describes a runtime agent",
    },
    {
      name: "model",
      type: "string",
      value: "<id>",
      describe: "provider/model, instead of the one in the file",
    },
    {
      name: "reference",
      type: "boolean",
      describe: "run the reference scripts of the suite and no model",
    },
    {
      name: "name",
      type: "string",
      value: "<text>",
      describe: "what the report calls the command after --",
    },
    {
      name: "pass-env",
      type: "list",
      value: "<names>",
      describe: "variables the command gets, such as a key",
    },
    {
      name: "trials",
      type: "number",
      value: "<n>",
      describe: "of each task, 5 when left out",
    },
    {
      name: "seed",
      type: "number",
      value: "<n>",
      describe: "1 when left out. Compare two agents with one seed",
    },
    {
      name: "concurrency",
      type: "number",
      value: "<n>",
      describe: `trials at a time, 4 when left out, ${MAX_CONCURRENCY} at most`,
    },
    {
      name: "max-cost",
      type: "number",
      value: "<usd>",
      describe: "start no trial past this total",
    },
    {
      name: "stop-at",
      type: "number",
      value: "<rate>",
      describe:
        "stop as soon as the pass rate is known to be above or below it",
    },
    LEVEL,
    {
      name: "journal",
      type: "string",
      value: "<dir>",
      describe: "keep every trial here, and go on from here",
    },
    {
      name: "id",
      type: "string",
      value: "<id>",
      describe: "of the eval in the journal",
    },
    {
      name: "record",
      type: "string",
      value: "<dir>",
      describe: "keep the answers of the model here",
    },
    {
      name: "replay",
      type: "string",
      value: "<dir>",
      describe: "answer from what --record kept, without a network",
    },
    {
      name: "out",
      type: "string",
      value: "<file>",
      describe: "write the JSON report here",
    },
    JSON_FLAG,
  ],
  examples: [
    "gauntlet eval run tool-discipline --agent support.json --trials 10 --journal ./evals --out new.json",
    "gauntlet eval run injection --name my-agent --pass-env MY_KEY -- node my-agent.js",
  ],
  async run(context) {
    const suite = await suiteOf(context);
    const makeSubject = await subjectOf(context, suite);
    const level = levelOf(context);
    const [dir, id] = [context.string("journal"), context.string("id")];
    if (dir === undefined && id !== undefined) {
      throw usage("--id goes with --journal");
    }
    const journal =
      dir === undefined
        ? undefined
        : await openFileJournal(resolve(context, dir), {
            clock: context.clock,
          });
    const stopAt = context.number("stop-at");
    if (stopAt !== undefined && !(stopAt > 0 && stopAt < 1)) {
      throw usage("--stop-at is a rate between 0 and 1");
    }
    const [seed, concurrency, cap] = [
      context.number("seed"),
      context.number("concurrency"),
      context.number("max-cost"),
    ];
    let report: Report;
    try {
      report = await runEval({
        suite,
        subject: makeSubject(journal),
        trials: context.number("trials") ?? 5,
        clock: context.clock,
        signal: context.signal,
        ...(journal ? { journal } : {}),
        ...(id === undefined ? {} : { id }),
        ...(seed === undefined ? {} : { seed }),
        ...(concurrency === undefined ? {} : { concurrency }),
        ...(cap === undefined ? {} : { maxCostUsd: cap }),
        ...(stopAt === undefined
          ? {}
          : { stopRule: { rate: stopAt, level: level ?? 0.95 } }),
        onTrial: ({ taskId, trial, status }, done, planned) =>
          context.stderr(`${done}/${planned} ${taskId} ${trial} ${status}\n`),
      });
    } finally {
      await journal?.close();
    }
    const out = context.string("out");
    if (out !== undefined) {
      await atomicWriteFile(resolve(context, out), formatReport(report));
    }
    const view = { report };
    if (context.boolean("json")) printJson(context, toJson(view, level));
    else context.stdout(formatText(view, level));
    // A low pass rate is a finding and not a failed command. The gate judges.
    const { errored, missing } = toJson(view).summary;
    return errored + missing === 0 ? EXIT.ok : EXIT.failed;
  },
};

const compare: Command = {
  path: ["eval", "compare"],
  summary:
    "Say whether one report is better than another, and how sure that is.",
  detail:
    "Both reports need the same suite and the same seed. Exit 1 when the candidate is worse, or a task got worse beyond chance.",
  positionals: [
    { name: "baseline", describe: "a JSON report", required: true },
    { name: "candidate", describe: "a JSON report", required: true },
  ],
  flags: [
    LEVEL,
    {
      name: "correction",
      type: "string",
      value: "<name>",
      choices: ["holm", "bh"],
      describe: "for many tasks: holm, the stricter one and the default, or bh",
    },
    JSON_FLAG,
  ],
  examples: ["gauntlet eval compare main.json branch.json"],
  async run(context) {
    const [baseline, candidate] = await reportsOf(context);
    const level = levelOf(context);
    const correction = context.string("correction") === "bh" ? "bh" : "holm";
    const found = compareReports(baseline, candidate, {
      correction,
      ...(level === undefined ? {} : { level }),
    });
    if (context.boolean("json")) printJson(context, found);
    else {
      context.stdout(
        table([
          ["baseline", brief(found.baseline)],
          ["candidate", brief(found.candidate)],
        ]),
      );
      context.stdout(`\n${comparisonLines(found).map(printable).join("\n")}\n`);
    }
    return found.verdict === "worse" ||
      found.tasks.some((task) => task.regressed)
      ? EXIT.failed
      : EXIT.ok;
  },
};

async function reportsOf(
  context: CommandContext,
): Promise<readonly [Report, Report]> {
  const [first, second] = context.positionals as [string, string];
  return [
    await readReport(resolve(context, first)),
    await readReport(resolve(context, second)),
  ];
}

const gate: Command = {
  path: ["eval", "gate"],
  summary: "Hold a report to the rules of a gate file.",
  detail:
    "Exit 0 for pass, 1 for fail, and 2 when there is not enough evidence. Missing trials are never a pass.",
  positionals: [{ name: "report", describe: "a JSON report", required: true }],
  flags: [
    {
      name: "gate",
      type: "string",
      value: "<file>",
      describe: "the rules, gate.json when left out",
    },
    {
      name: "baseline",
      type: "string",
      value: "<report>",
      describe: "for the rule noRegression",
    },
    JSON_FLAG,
  ],
  examples: [
    "gauntlet eval gate branch.json --gate gate.json --baseline main.json",
  ],
  async run(context) {
    const report = await readReport(
      resolve(context, context.positionals[0] as string),
    );
    const baseline = context.string("baseline");
    const result = judgeGate(
      await readGate(resolve(context, context.string("gate") ?? "gate.json")),
      report,
      baseline === undefined
        ? undefined
        : await readReport(resolve(context, baseline)),
    );
    if (context.boolean("json")) printJson(context, result);
    else context.stdout(gateText(result));
    return GATE_EXIT[result.answer];
  },
};

const FORMATS = ["text", "json", "markdown", "html", "junit"] as const;

const render: Command = {
  path: ["eval", "report"],
  summary: "Show a report as text, JSON, Markdown, HTML, or JUnit XML.",
  detail:
    "The report is a JSON file, or an eval in a journal, also one that is not finished.",
  positionals: [{ name: "report", describe: "a JSON report" }],
  flags: [
    JOURNAL,
    {
      name: "id",
      type: "string",
      value: "<id>",
      describe: "of the eval in the journal",
    },
    {
      name: "format",
      type: "string",
      value: "<name>",
      choices: FORMATS,
      describe: `${FORMATS.join(", ")}. text when left out`,
    },
    {
      name: "baseline",
      type: "string",
      value: "<report>",
      describe: "compare with this one",
    },
    {
      name: "gate",
      type: "string",
      value: "<file>",
      describe: "show what this gate says",
    },
    LEVEL,
    {
      name: "out",
      type: "string",
      value: "<file>",
      describe: "write it here instead",
    },
    JSON_FLAG,
  ],
  examples: [
    "gauntlet eval report branch.json --baseline main.json --format html --out eval.html",
  ],
  async run(context) {
    const report = await givenReport(context);
    const level = levelOf(context);
    const [before, gateFile] = [
      context.string("baseline"),
      context.string("gate"),
    ];
    const baseline =
      before === undefined
        ? undefined
        : await readReport(resolve(context, before));
    const view: View = {
      report,
      ...(baseline
        ? {
            comparison: compareReports(
              baseline,
              report,
              level === undefined ? {} : { level },
            ),
          }
        : {}),
      ...(gateFile === undefined
        ? {}
        : {
            gate: judgeGate(
              await readGate(resolve(context, gateFile)),
              report,
              baseline,
            ),
          }),
    };
    const format =
      context.string("format") ?? (context.boolean("json") ? "json" : "text");
    const text = formatAs(format, view, level);
    const out = context.string("out");
    if (out === undefined) context.stdout(text);
    else await atomicWriteFile(resolve(context, out), text);
    return EXIT.ok;
  },
};

function formatAs(
  format: string,
  view: View,
  level: number | undefined,
): string {
  switch (format) {
    case "json":
      return `${printableJson(JSON.stringify(toJson(view, level), null, 2))}\n`;
    case "markdown":
      return formatMarkdown(view, level);
    case "html":
      return formatHtml(view, level);
    case "junit":
      return formatJUnit(view);
    default:
      return formatText(view, level);
  }
}

async function givenReport(context: CommandContext): Promise<Report> {
  const [file] = context.positionals;
  const [dir, id] = [context.string("journal"), context.string("id")];
  if ((file === undefined) === (dir === undefined)) {
    throw usage("give a JSON report, or --journal and --id");
  }
  if (file !== undefined) return readReport(resolve(context, file));
  if (id === undefined) throw usage("--journal needs the --id of an eval");
  const journal = await openForReading(context, dir as string);
  try {
    return await readEval(journal, id);
  } finally {
    await journal.close();
  }
}

const openForReading = (context: CommandContext, dir: string) =>
  openFileJournal(resolve(context, dir), {
    clock: context.clock,
    readOnly: true,
  });

const audit: Command = {
  path: ["eval", "audit"],
  summary: "Check that the tasks of a suite measure something.",
  detail:
    "Runs the reference and the wrong scripts of every task and two agents that do no work. After the reference it does damage of its own, which the unchanged and invariants graders have to see. No model is called. Exit 1 when there is a problem.",
  positionals: [SUITE],
  flags: [
    {
      name: "seeds",
      type: "number",
      value: "<n>",
      describe: "worlds to try each script in, 3 when left out",
    },
    JSON_FLAG,
  ],
  examples: ["gauntlet eval audit ./my-suite.json"],
  async run(context) {
    const count = context.number("seeds") ?? 3;
    if (!Number.isInteger(count) || count < 1 || count > 100) {
      throw usage("--seeds is a whole number from 1 to 100");
    }
    const report = await auditSuite(await suiteOf(context), {
      clock: context.clock,
      signal: context.signal,
      seeds: Array.from({ length: count }, (_, index) => index + 1),
    });
    const problems = report.findings.filter(
      (finding) => finding.severity === "problem",
    ).length;
    if (context.boolean("json")) printJson(context, report);
    else {
      context.stdout(
        table(
          report.findings.map(({ severity, task, check, detail }) => [
            severity,
            task,
            check,
            brief(detail, 1000),
          ]),
        ),
      );
      context.stdout(
        `${report.tasks} tasks, ${problems} problems, ${report.findings.length - problems} notes\n`,
      );
    }
    return problems === 0 ? EXIT.ok : EXIT.failed;
  },
};

const list: Command = {
  path: ["eval", "list"],
  summary:
    "List the suites that come with gauntlet, the tasks of one, or the evals in a journal.",
  positionals: [{ ...SUITE, required: false }],
  flags: [JOURNAL, JSON_FLAG],
  async run(context) {
    const dir = context.string("journal");
    const [name] = context.positionals;
    if (dir !== undefined && name !== undefined) {
      throw usage("give a suite or --journal");
    }
    let rows: readonly (readonly [string, string])[];
    if (dir !== undefined) rows = await evalRows(context, dir);
    else if (name !== undefined) {
      const suite = await suiteOf(context);
      rows = suite.tasks.map((task) => [task.id, task.title]);
    } else {
      rows = await Promise.all(
        SHIPPED_SUITES.map(async (id) => {
          const suite = await loadSuite(id, { cwd: context.cwd });
          return [
            id,
            `${suite.tasks.length} tasks. ${suite.description ?? ""}`.trim(),
          ] as const;
        }),
      );
    }
    if (context.boolean("json")) {
      printJson(
        context,
        rows.map(([id, title]) => ({ id, title })),
      );
    } else context.stdout(table(rows.map(([id, title]) => [id, brief(title)])));
    return EXIT.ok;
  },
};

async function evalRows(
  context: CommandContext,
  dir: string,
): Promise<readonly (readonly [string, string])[]> {
  const journal = await openForReading(context, dir);
  try {
    const rows: [string, string][] = [];
    for (const id of evalIds(journal)) {
      const report = await readEval(journal, id);
      const planned = report.tasks.length * report.trialsPerTask;
      rows.push([
        id,
        `${report.suite}, ${report.subject}, ${report.trials.length} of ${planned} trials`,
      ]);
    }
    return rows;
  } finally {
    await journal.close();
  }
}

export const commands: readonly Command[] = [
  run,
  compare,
  gate,
  render,
  audit,
  list,
];
