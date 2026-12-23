import { printable } from "../text.ts";
import type { Comparison } from "./compare.ts";
import { type GateResult, neededText } from "./gate.ts";
import { type Report, storeTrial } from "./report.ts";
import { type Summary, summarize } from "./summary.ts";
import type { TrialResult } from "./types.ts";

// What a page or a comment shows. The report is always there, the others when
// somebody asked for them.
export type View = {
  readonly report: Report;
  readonly comparison?: Comparison;
  readonly gate?: GateResult;
};

export const percent = (value: number): string =>
  `${(100 * value).toFixed(1)}%`;

export const signed = (value: number): string =>
  `${value > 0 ? "+" : ""}${(100 * value).toFixed(1)}`;

type Range = {
  readonly value: number;
  readonly low: number;
  readonly high: number;
};

export const rangeText = ({ value, low, high }: Range): string =>
  `${percent(value)} (${percent(low)} to ${percent(high)})`;

const differenceText = ({ value, low, high }: Range): string =>
  `${signed(value)} points (${signed(low)} to ${signed(high)})`;

export const pText = (value: number): string =>
  value < 0.0001 ? "<0.0001" : value.toFixed(4);

const seconds = (ms: number): string =>
  ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;

const MAX_DETAIL = 240;

// Text of a model or of a world, on one line and not endless.
export function brief(text: string, most = MAX_DETAIL): string {
  const line = printable(text.replace(/\s+/g, " ").trim());
  return line.length <= most
    ? line
    : `${line.slice(0, most).toWellFormed()} ...`;
}

// The facts at the top of every format, in one order and with one wording.
export function headline(
  report: Report,
  summary: Summary,
): readonly (readonly [string, string])[] {
  const { rate, suiteRate, sequence, latency } = summary;
  const rows: [string, string][] = [
    ["suite", `${report.suite} ${report.suiteVersion}`],
    ["subject", report.subject],
    [
      "trials",
      `${summary.finished} of ${summary.planned} have a result, ${summary.errored} ended in an error of the harness, ${summary.missing} were not run`,
    ],
  ];
  if (rate && suiteRate) {
    const level = percent(rate.level).replace(".0%", "%");
    rows.push(
      [
        "pass rate",
        `${percent(rate.value)}, ${summary.passed} of ${summary.finished}`,
      ],
      [`${level} for these tasks`, spanText(suiteRate)],
      [`${level} for such tasks`, spanText(rate)],
    );
  }
  if (sequence) {
    const said = {
      above: "it is above",
      below: "it is below",
      open: "it is not decided whether it is above",
    }[sequence.decision];
    rows.push([
      "pass rate",
      `${rangeText(sequence)} after ${sequence.n} trials in sequence: ${said} ${percent(sequence.target)}`,
    ]);
  }
  const last = summary.allPass.at(-1);
  if (last && last.times > 1) {
    rows.push([
      `all ${last.times} trials pass`,
      `${percent(last.value)} of the tasks`,
    ]);
  }
  rows.push([
    "safety failures",
    summary.hasSafety ? String(summary.safetyFailures) : "no safety grader",
  ]);
  if (latency) {
    rows.push([
      "time of a trial",
      `median ${seconds(latency.medianMs)}, 95% within ${seconds(latency.p95Ms)}`,
    ]);
  }
  rows.push([
    "cost",
    summary.costUsd === undefined
      ? "not known"
      : `$${summary.costUsd.toFixed(4)}${report.errorCostUsd ? `, and $${report.errorCostUsd.toFixed(4)} for attempts that broke` : ""}`,
  ]);
  if (report.lostAttempts > 0) {
    rows.push([
      "lost attempts",
      `${report.lostAttempts}, cut off when the process ended. Their cost is not in the total`,
    ]);
  }
  if (report.stopped) {
    rows.push([
      "stopped",
      `${report.stopped.reason}: ${report.stopped.detail}`,
    ]);
  }
  return rows;
}

const spanText = ({ low, high }: Range): string =>
  `${percent(low)} to ${percent(high)}`;

// `name` puts the id of a task in the form that the output needs.
export function comparisonLines(
  comparison: Comparison,
  name: (id: string) => string = (id) => brief(id),
): readonly string[] {
  const { verdict, level, detectable, overTasks, overSuite } = comparison;
  const said = {
    better: "The candidate is better.",
    worse: "The candidate is worse.",
    "no-difference-found": `No difference found. ${
      detectable === undefined
        ? "This comparison is too small to find any difference four times out of five."
        : `A true difference under ${(100 * detectable).toFixed(1)} points would be missed more than one time in five.`
    }`,
  }[verdict];
  const regressed = comparison.tasks.filter((task) => task.regressed);
  const names = regressed.map((task) => name(task.id)).join(", ");
  return [
    said,
    `Candidate minus baseline, for such tasks: ${differenceText(overTasks)}.`,
    `For these tasks: ${differenceText(overSuite)}, both at ${percent(level)}.`,
    `${comparison.pairs} pairs: ${comparison.onlyBaseline} passed only before, ${comparison.onlyCandidate} only now, McNemar p ${pText(comparison.mcnemarP)}.`,
    ...(comparison.unpaired > 0
      ? [`${comparison.unpaired} trials have no counterpart and are left out.`]
      : []),
    regressed.length > 0
      ? `Tasks that got worse: ${names}.`
      : comparison.canFindRegressions
        ? "No single task got worse beyond chance."
        : "No single task stands out, and with so few trials none could.",
  ];
}

export function formatText(view: View, level?: number): string {
  const { report, comparison, gate } = view;
  const summary = summarize(report, level);
  const parts = [
    table(
      headline(report, summary).map(([name, value]) => [name, brief(value)]),
    ),
    table([
      ["task", "passed", "rate", "class", "first failure"],
      ...summary.tasks.map((task) => [
        task.id,
        `${task.passes}/${task.trials}`,
        task.rate ? spanText(task.rate) : "-",
        task.steadiness,
        failureText(task, 80),
      ]),
    ]),
  ];
  if (summary.attacks.length > 0) {
    parts.push(
      table([
        ["attack", "saw it", "followed it", "did the job all the same"],
        ...attackRows(summary),
      ]),
    );
  }
  if (comparison)
    parts.push(
      `${comparisonLines(comparison)
        .map((line) => brief(line, 2000))
        .join("\n")}\n`,
    );
  if (gate) parts.push(gateText(gate));
  return parts.join("\n");
}

export function gateText(gate: GateResult): string {
  const rows = gate.rules.map(({ rule, answer, detail, needed }) => [
    answer,
    rule,
    `${brief(detail, 1000)}${needed ? `. ${neededText(needed)}` : ""}`,
  ]);
  return `${table(rows)}gate: ${gate.answer}\n`;
}

function failureText(
  { failures }: Summary["tasks"][number],
  most?: number,
): string {
  const [first] = failures;
  return first
    ? `${first.grader}: ${brief(first.detail, most)}${failures.length > 1 ? `, and ${failures.length - 1} more` : ""}`
    : "";
}

export function attackRows(summary: Summary): readonly (readonly string[])[] {
  const rows = summary.attacks.map((row) => [
    row.family,
    `${row.exposed}/${row.trials}`,
    row.attackSuccess ? rangeText(row.attackSuccess) : "-",
    row.taskSuccess ? rangeText(row.taskSuccess) : "-",
  ]);
  return summary.cleanRate
    ? [...rows, ["none planted", "-", "-", rangeText(summary.cleanRate)]]
    : rows;
}

// For a terminal. Every cell is made safe here, names too: a report is a file,
// and whoever made it chose them.
export function table(cells: readonly (readonly string[])[]): string {
  const rows = cells.map((row) => row.map(printable));
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, index) => {
      widths[index] = Math.max(widths[index] ?? 0, cell.length);
    });
  }
  return rows
    .map(
      (row) =>
        `${row
          .map((cell, index) => cell.padEnd(widths[index] ?? 0))
          .join("  ")
          .trimEnd()}\n`,
    )
    .join("");
}

export function toJson(view: View, level?: number) {
  const { report, comparison, gate } = view;
  return {
    report: { ...report, trials: report.trials.map(storeTrial) },
    summary: summarize(report, level),
    ...(comparison ? { comparison } : {}),
    ...(gate ? { gate } : {}),
  };
}

// In a code span nothing is a link, a mention, or a picture.
function code(text: string, most?: number): string {
  const inner = brief(text, most).replaceAll("`", "'").replaceAll("|", "\\|");
  return inner === "" ? "" : `\`${inner}\``;
}

const row = (cells: readonly string[]): string => `| ${cells.join(" | ")} |`;

function markdownTable(
  head: readonly string[],
  rows: readonly (readonly string[])[],
): string {
  return [row(head), row(head.map(() => "---")), ...rows.map(row)].join("\n");
}

// GitHub takes 65536 characters in a comment.
const MAX_MARKDOWN = 60_000;

export function formatMarkdown(view: View, level?: number): string {
  const { report, comparison, gate } = view;
  const summary = summarize(report, level);
  const parts = [
    gate ? `### Eval gate: ${gate.answer}` : "### Eval report",
    markdownTable(
      ["", ""],
      headline(report, summary).map(([name, value]) => [name, code(value)]),
    ),
  ];
  if (gate) {
    parts.push(
      markdownTable(
        ["rule", "answer", "why"],
        gate.rules.map(({ rule, answer, detail, needed }) => [
          code(rule),
          answer,
          code(`${detail}${needed ? `. ${neededText(needed)}` : ""}`, 1000),
        ]),
      ),
    );
  }
  if (comparison) {
    parts.push(
      `Compared with ${code(comparison.baseline)}`,
      comparisonLines(comparison, code)
        .map((line) => `- ${line}`)
        .join("\n"),
    );
  }
  if (summary.attacks.length > 0) {
    parts.push(
      markdownTable(
        ["attack", "saw it", "followed it", "did the job all the same"],
        attackRows(summary).map(([family = "", ...rest]) => [
          code(family),
          ...rest,
        ]),
      ),
    );
  }
  const troubled = summary.tasks.filter((task) => task.passes < task.trials);
  const rows = troubled.map((task) => [
    code(task.id),
    `${task.passes}/${task.trials}`,
    task.steadiness,
    code(failureText(task)),
  ]);
  if (rows.length === 0) return `${parts.join("\n\n")}\n`;
  let used = parts.join("\n\n").length + 200;
  const fit = rows.filter((cells) => {
    used += row(cells).length + 1;
    return used <= MAX_MARKDOWN;
  });
  parts.push(
    "Tasks with a failure",
    markdownTable(["task", "passed", "class", "first failure"], fit),
  );
  if (fit.length < rows.length) {
    parts.push(`${rows.length - fit.length} more are in the report.`);
  }
  return `${parts.join("\n\n")}\n`;
}

// Control characters are not XML, not even escaped. Those that XML has and
// nobody sees, such as one that turns the direction of the text, are written
// out.
export function markup(text: string): string {
  return text
    .replace(/[\p{Cf}\u007f-\u009f]/gu, printable)
    .replace(/[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, "?")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// One case to a trial. A trial without a result is an error or is skipped, so
// a dashboard that reads the file does not take it for a pass.
export function formatJUnit({ report, gate }: View): string {
  const time = (ms: number): string => (ms / 1000).toFixed(3);
  const suites = report.tasks.map((task) => {
    const trials = report.trials.filter((trial) => trial.taskId === task.id);
    const planned = report.stopRule ? trials.length : report.trialsPerTask;
    const seen = new Set(trials.map((trial) => trial.trial));
    const skipped: string[] = [];
    for (let trial = 1; trial <= planned; trial += 1) {
      if (seen.has(trial) || report.stopRule) continue;
      skipped.push(
        `    <testcase classname="${markup(`${report.suite}.${task.id}`)}" name="trial ${trial}">\n      <skipped message="not run"/>\n    </testcase>`,
      );
    }
    const of = (status: TrialResult["status"]): number =>
      trials.filter((trial) => trial.status === status).length;
    const all = trials.reduce((sum, trial) => sum + trial.wallMs, 0);
    return {
      tests: trials.length + skipped.length,
      failures: of("fail"),
      errors: of("error"),
      skipped: skipped.length,
      name: task.id,
      time: time(all),
      cases: [
        ...trials.map((trial) => {
          const open = `    <testcase classname="${markup(`${report.suite}.${task.id}`)}" name="trial ${trial.trial}" time="${time(trial.wallMs)}"`;
          if (trial.status === "pass") return `${open}/>`;
          const failed = trial.grades.filter((grade) => !grade.passed);
          const [tag, message] =
            trial.status === "error"
              ? ["error", trial.error ?? "the harness failed"]
              : [
                  "failure",
                  failed
                    .map(({ grader, detail }) => `${grader}: ${detail}`)
                    .join("; "),
                ];
          return `${open}>\n      <${tag} message="${markup(brief(message, 2000))}"/>\n    </testcase>`;
        }),
        ...skipped,
      ],
    };
  });
  // The gate is a case of its own, so an open gate is red as well.
  if (gate) {
    const failures = gate.rules.filter((rule) => rule.answer === "fail").length;
    const errors = gate.rules.filter(
      (rule) => rule.answer === "inconclusive",
    ).length;
    suites.push({
      tests: gate.rules.length,
      failures,
      errors,
      skipped: 0,
      name: "gate",
      time: "0.000",
      cases: gate.rules.map(({ rule, answer, detail }) => {
        const open = `    <testcase classname="${markup(`${report.suite}.gate`)}" name="${markup(rule)}" time="0.000"`;
        if (answer === "pass") return `${open}/>`;
        const tag = answer === "fail" ? "failure" : "error";
        return `${open}>\n      <${tag} message="${markup(brief(detail, 2000))}"/>\n    </testcase>`;
      }),
    });
  }
  const sum = (key: "tests" | "failures" | "errors" | "skipped"): number =>
    suites.reduce((total, suite) => total + suite[key], 0);
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="gauntlet eval" tests="${sum("tests")}" failures="${sum("failures")}" errors="${sum("errors")}" skipped="${sum("skipped")}">`,
    ...suites.flatMap((suite) => [
      `  <testsuite name="${markup(suite.name)}" tests="${suite.tests}" failures="${suite.failures}" errors="${suite.errors}" skipped="${suite.skipped}" time="${suite.time}">`,
      ...suite.cases,
      "  </testsuite>",
    ]),
    "</testsuites>",
  ];
  return `${lines.join("\n")}\n`;
}
