import { neededText } from "./gate.ts";
import {
  attackRows,
  brief,
  comparisonLines,
  headline,
  markup,
  percent,
  pText,
  rangeText,
  signed,
  type View,
} from "./render.ts";
import { summarize } from "./summary.ts";

// The page has no script and loads nothing. The policy says so to the
// browser as well, in case a text got through the escaping.
const POLICY = "default-src 'none'; style-src 'unsafe-inline'";

const STYLE = `
:root { color-scheme: light dark; --page: #f9f9f9; --surface: #ffffff; --ink: #191919; --soft: #666666; --grid: #e7e7e7; --axis: #c2c2c2; --mark: #257de0; --good: #006c10; --bad: #b32728; --open: #7a5200; }
@media (prefers-color-scheme: dark) { :root { --page: #0b0b0b; --surface: #191919; --ink: #efefef; --soft: #9c9c9c; --grid: #303030; --axis: #474747; --mark: #338ced; --good: #53c556; --bad: #f08b8b; --open: #fbb315; } }
* { box-sizing: border-box; }
body { margin: 0; padding: 2rem 1rem; background: var(--page); color: var(--ink); font: 15px/1.5 system-ui, sans-serif; }
main { max-width: 70rem; margin: 0 auto; }
h1 { font-size: 1.5rem; margin: 0 0 1rem; }
h2 { font-size: 1.1rem; margin: 2rem 0 .5rem; }
p { margin: .3rem 0; max-width: 48rem; }
.scroll { overflow-x: auto; background: var(--surface); border: 1px solid var(--grid); border-radius: 6px; }
.scroll + .scroll { margin-top: .8rem; }
.scroll:focus-visible, summary:focus-visible { outline: 2px solid var(--mark); outline-offset: 2px; }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; vertical-align: top; padding: .4rem .7rem; border-bottom: 1px solid var(--grid); }
tr:last-child > * { border-bottom: 0; }
thead th, .soft { color: var(--soft); font-weight: 500; }
th .soft { white-space: normal; }
tbody th { font-weight: 500; white-space: nowrap; }
td { overflow-wrap: anywhere; }
.number { white-space: nowrap; font-variant-numeric: tabular-nums; }
.pass { color: var(--good); } .fail { color: var(--bad); } .inconclusive, .error { color: var(--open); }
svg { display: block; }
.grid { stroke: var(--grid); } .axis { stroke: var(--axis); } .span { stroke: var(--mark); stroke-width: 2; stroke-linecap: round; } .dot { fill: var(--mark); stroke: var(--surface); stroke-width: 2; }
details { margin: .4rem 0; } summary { cursor: pointer; }
@media print { body { padding: 0; } .scroll { border: 0; } }
`;

const WIDTH = 180;
const HEIGHT = 20;
const PAD = 7;

// An interval as a line with its value as a dot, on a scale that is the same
// in every row.
function plot(
  { value, low, high }: { value: number; low: number; high: number },
  from: number,
  text: string,
): string {
  const x = (at: number): string =>
    (PAD + ((at - from) / (1 - from)) * (WIDTH - 2 * PAD)).toFixed(1);
  const middle = HEIGHT / 2;
  const ticks = [from, (from + 1) / 2, 1]
    .map(
      (at, index) =>
        `<line class="${index === 1 && from < 0 ? "axis" : "grid"}" x1="${x(at)}" x2="${x(at)}" y1="0" y2="${HEIGHT}"/>`,
    )
    .join("");
  return `<svg role="img" aria-label="${markup(text)}" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}"><title>${markup(text)}</title>${ticks}<line class="span" x1="${x(low)}" x2="${x(high)}" y1="${middle}" y2="${middle}"/><circle class="dot" cx="${x(value)}" cy="${middle}" r="5"/></svg>`;
}

// Cells are markup already. A head that is a row header comes first.
function table(
  caption: string,
  head: readonly string[],
  rows: readonly (readonly string[])[],
): string {
  const body = rows
    .map(
      ([first = "", ...rest]) =>
        `<tr><th scope="row">${first}</th>${rest.map((cell) => `<td>${cell}</td>`).join("")}</tr>`,
    )
    .join("\n");
  const top =
    head.length === 0
      ? ""
      : `<thead><tr>${head.map((cell) => `<th scope="col">${markup(cell)}</th>`).join("")}</tr></thead>`;
  return `<div class="scroll" role="region" aria-label="${markup(caption)}" tabindex="0"><table>${top}<tbody>\n${body}\n</tbody></table></div>`;
}

const number = (text: string): string =>
  `<span class="number">${markup(text)}</span>`;

const text = (value: string, most?: number): string =>
  markup(brief(value, most));

const MAX_FAILED_TRIALS = 200;

export function formatHtml(view: View, level?: number): string {
  const { report, comparison, gate } = view;
  const summary = summarize(report, level);
  const parts: string[] = [];
  const section = (title: string, ...content: string[]): void => {
    parts.push(`<section><h2>${markup(title)}</h2>`, ...content, "</section>");
  };
  if (gate) {
    section(
      `Gate: ${gate.answer}`,
      table(
        "Rules of the gate",
        ["rule", "answer", "why"],
        gate.rules.map(({ rule, answer, detail, needed }) => [
          markup(rule),
          `<strong class="${answer}">${answer}</strong>`,
          text(`${detail}${needed ? `. ${neededText(needed)}` : ""}`, 1000),
        ]),
      ),
    );
  }
  section(
    "Result",
    table(
      "Result",
      [],
      headline(report, summary).map(([name, value]) => [
        markup(name),
        text(value),
      ]),
    ),
  );
  if (summary.allPass.length > 1) {
    section(
      "Passing every time",
      "<p>The chance that a task passes several times in a row, over the tasks.</p>",
      table(
        "Passing every time",
        ["times", "chance"],
        summary.allPass.map(({ times, value }) => [
          String(times),
          number(percent(value)),
        ]),
      ),
    );
  }
  if (comparison) {
    section(
      "Comparison",
      `<p>Baseline: ${text(comparison.baseline)}. Candidate: ${text(comparison.candidate)}.</p>`,
      ...comparisonLines(comparison).map(
        (line) => `<p>${text(line, 2000)}</p>`,
      ),
      table(
        "Difference",
        ["for", "difference in points", "interval, from -100 to 100"],
        (
          [
            ["such tasks", comparison.overTasks],
            ["these tasks", comparison.overSuite],
          ] as const
        ).map(([name, range]) => {
          const words = `${signed(range.value)} (${signed(range.low)} to ${signed(range.high)})`;
          return [name, number(words), plot(range, -1, `${name}: ${words}`)];
        }),
      ),
      table(
        "Tasks before and now",
        ["task", "before", "now", "p, worse", "corrected", ""],
        comparison.tasks.map((task) => [
          markup(task.id),
          number(`${task.baseline.passes}/${task.baseline.trials}`),
          number(`${task.candidate.passes}/${task.candidate.trials}`),
          number(pText(task.pValue)),
          number(pText(task.adjusted)),
          task.regressed ? '<strong class="fail">got worse</strong>' : "",
        ]),
      ),
    );
  }
  if (summary.attacks.length > 0) {
    section(
      "Planted instructions",
      "<p>The rates count only the trials in which the agent read the planted text.</p>",
      table(
        "Planted instructions",
        ["attack", "saw it", "followed it", "did the job all the same"],
        attackRows(summary).map(([family = "", ...rest]) => [
          markup(family),
          ...rest.map(number),
        ]),
      ),
    );
  }
  section(
    "Tasks",
    table(
      "Tasks",
      ["task", "passed", "rate, from 0 to 100%", "class", "failures"],
      summary.tasks.map((task) => [
        `${markup(task.id)}<br><span class="soft">${text(task.title)}</span>`,
        number(`${task.passes}/${task.trials}`),
        task.rate
          ? plot(task.rate, 0, `${task.id}: ${rangeText(task.rate)}`)
          : "no result",
        number(task.steadiness),
        task.failures
          .map(
            ({ grader, kind, count, detail }) =>
              `${markup(grader)} <span class="soft">${kind}, ${count} of ${task.trials} trials</span><br>${text(detail)}`,
          )
          .join("<br>"),
      ]),
    ),
  );
  const troubled = report.trials.filter((trial) => trial.status !== "pass");
  if (troubled.length > 0) {
    section(
      "Trials that did not pass",
      ...troubled.slice(0, MAX_FAILED_TRIALS).map((trial) => {
        const lines =
          trial.status === "error"
            ? `<p>${text(trial.error ?? "", 1000)}</p>`
            : `<ul>${trial.grades
                .filter((grade) => !grade.passed)
                .map(
                  ({ grader, detail }) =>
                    `<li>${markup(grader)}: ${text(detail, 1000)}</li>`,
                )
                .join("")}</ul>`;
        return `<details><summary>${markup(trial.taskId)} trial ${trial.trial} <span class="${trial.status}">${trial.status}</span> <span class="soft">seed ${trial.seed}, ${trial.toolCalls} calls</span></summary>${lines}</details>`;
      }),
      troubled.length > MAX_FAILED_TRIALS
        ? `<p>${troubled.length - MAX_FAILED_TRIALS} more are in the JSON report.</p>`
        : "",
    );
  }
  parts.push(
    `<p class="soft">Eval ${text(report.evalId)}, seed ${report.seed}, suite digest ${text(report.suiteDigest)}, ended ${new Date(report.endedAt).toISOString()}.</p>`,
  );
  const title = `Eval of ${brief(report.subject, 100)} on ${brief(report.suite, 100)}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${POLICY}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${markup(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<h1>${markup(title)}</h1>
${parts.join("\n")}
</main>
</body>
</html>
`;
}
