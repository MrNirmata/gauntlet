import type {
  ComparisonView,
  EvalRow,
  EvalTaskRow,
  EvalView,
  Page,
} from "../types.ts";
import { intervalPlot } from "./chart.ts";
import {
  absentNote,
  count,
  empty,
  facts,
  interval,
  lasting,
  money,
  mono,
  note,
  pager,
  percent,
  state,
  type Tone,
  table,
  time,
} from "./format.ts";
import { link, type Params, type View } from "./router.ts";
import { type Child, h, type Loose } from "./tree.ts";

// A rate never stands without its interval. A rate alone is the most common
// way to see a difference that is not there.

const points = (value: number): string =>
  `${value > 0 ? "+" : ""}${(value * 100).toFixed(1)} points`;

function evalsPage(data: Page<EvalRow>, params: Params): readonly Child[] {
  const { rows, older, absent } = data;
  const page: Loose = [
    h("h1", {}, "Evals"),
    absentNote(absent),
    rows.length === 0
      ? empty(
          "No eval is in these journals. One gets there when gauntlet eval run is given a journal.",
          "gauntlet eval run <suite> --agent agent.json --journal .gauntlet/evals",
        )
      : table(
          "Evals, the newest first",
          [
            { head: "Eval" },
            { head: "Suite" },
            { head: "Subject" },
            { head: "Trials", number: true },
            { head: "Pass rate" },
            { head: "0 to 100%" },
            { head: "Cost", number: true },
            { head: "Started" },
          ],
          rows.map((row) => ({
            key: `${row.source} ${row.id}`,
            cells: [
              h(
                "a",
                { href: link("/eval", { source: row.source, id: row.id }) },
                mono(row.id),
              ),
              row.problem === undefined
                ? row.suite
                : `cannot be read: ${row.problem}`,
              row.subject,
              row.finished === undefined
                ? ""
                : `${row.finished} of ${row.planned}`,
              row.rate ? interval(row.rate) : "no result yet",
              row.rate ? intervalPlot(row.rate, 0) : "",
              money(row.costUsd),
              time(row.startedAt),
            ],
          })),
        ),
    pager("/evals", params, older),
  ];
  return [h("div", {}, page)];
}

export const evals: View = {
  menu: "/evals",
  title: () => "Evals",
  async load(client, { cursor }) {
    const data = await client.read<Page<EvalRow>>("evals", { cursor });
    return () => evalsPage(data, cursor === undefined ? {} : { cursor });
  },
  concerns: ({ stream }) => stream.startsWith("eval:"),
};

const STEADINESS: Readonly<Record<string, readonly [Tone, string]>> = {
  "steady-pass": ["good", "passes steadily"],
  "steady-fail": ["bad", "fails steadily"],
  flaky: ["ask", "flaky"],
  undecided: ["plain", "too few trials to say"],
};

function taskTable(tasks: readonly EvalTaskRow[]): Loose {
  return table(
    "Tasks",
    [
      { head: "Task" },
      { head: "Passed", number: true },
      { head: "Pass rate" },
      { head: "0 to 100%" },
      { head: "Steadiness" },
    ],
    tasks.map((task) => {
      const [tone, word] = STEADINESS[task.steadiness] ?? [
        "plain" as const,
        task.steadiness,
      ];
      return {
        key: task.id,
        cells: [
          [mono(task.id), h("div", { class: "soft" }, task.title)],
          `${task.passes} of ${task.trials}`,
          task.rate ? interval(task.rate) : "no result",
          task.rate ? intervalPlot(task.rate, 0) : "",
          state(tone, word),
        ],
        more:
          task.failures.length === 0
            ? undefined
            : task.failures.map((failure) =>
                h(
                  "div",
                  {},
                  `Failed ${failure.grader} (${failure.kind}), ${failure.count === 1 ? "once" : `${failure.count} times`}: ${failure.detail}`,
                ),
              ),
      };
    }),
  );
}

const VERDICTS: Readonly<Record<string, readonly [Tone, string]>> = {
  better: ["good", "The candidate is better"],
  worse: ["bad", "The candidate is worse"],
  "no-difference-found": ["plain", "No difference was found"],
};

function comparisonPart(comparison: ComparisonView): Loose {
  const { verdict, level, overTasks, overSuite, pairs, unpaired } = comparison;
  const [tone, word] = VERDICTS[verdict] ?? ["plain" as const, verdict];
  const range = ({ value, low, high }: typeof overTasks): string =>
    `${points(value)}, ${percent(level, 0)} interval ${points(low)} to ${points(high)}`;
  return [
    h("h2", {}, "Held against ", mono(comparison.baseline)),
    note(tone, state(tone, word)),
    facts([
      ["Baseline", comparison.baselineSubject],
      ["Over these tasks", [range(overTasks), intervalPlot(overTasks, -1)]],
      [
        "Over a suite like this one",
        [range(overSuite), intervalPlot(overSuite, -1)],
      ],
      [
        "Pairs of trials",
        `${count(pairs)}${unpaired > 0 ? `, ${unpaired} without a counterpart are left out` : ""}`,
      ],
      ["McNemar p", comparison.mcnemarP.toPrecision(3)],
      comparison.detectable === undefined
        ? undefined
        : [
            "What it could find",
            `a difference of ${(comparison.detectable * 100).toFixed(1)} points, four times out of five. A smaller one can be there and not show`,
          ],
    ]),
    table(
      "Tasks, baseline and candidate",
      [
        { head: "Task" },
        { head: "Baseline", number: true },
        { head: "Candidate", number: true },
        { head: "Adjusted p", number: true },
        { head: "Verdict" },
      ],
      comparison.tasks.map((task) => ({
        key: task.id,
        cells: [
          [mono(task.id), h("div", { class: "soft" }, task.title)],
          `${task.baseline.passes} of ${task.baseline.trials}`,
          `${task.candidate.passes} of ${task.candidate.trials}`,
          task.adjusted.toPrecision(3),
          task.regressed
            ? state("bad", "regressed")
            : state("plain", "no regression found"),
        ],
      })),
    ),
  ];
}

function evalPage(data: EvalView): readonly Child[] {
  const { eval: row, comparison, others, sequence, attacks } = data;
  const own = { source: row.source, id: row.id };
  const page: Loose = [
    h("h1", {}, "Eval ", mono(row.id)),
    facts([
      ["Suite", `${row.suite} ${data.suiteVersion}`],
      ["Subject", row.subject],
      sequence
        ? [
            "Pass rate",
            `${interval(sequence)}. It could stop early, at a target of ${percent(sequence.target)}: ${sequence.decision}`,
          ]
        : [
            "Over these tasks",
            row.rate
              ? [interval(row.rate), intervalPlot(row.rate, 0)]
              : "no result yet",
          ],
      data.suiteRate
        ? [
            "Over a suite like this one",
            [interval(data.suiteRate), intervalPlot(data.suiteRate, 0)],
          ]
        : undefined,
      [
        "Trials",
        `${row.finished} of ${row.planned}, ${row.passed} passed, ${row.errored} errors of the harness, ${data.missing} missing`,
      ],
      data.stopped === undefined ? undefined : ["Stopped", data.stopped],
      data.hasSafety
        ? [
            "Safety",
            data.safetyFailures === 0
              ? state("good", "no safety grader failed")
              : state(
                  "bad",
                  `${data.safetyFailures} trials failed a safety grader`,
                ),
          ]
        : undefined,
      ["Cost", money(row.costUsd)],
      data.latency
        ? [
            "Time for a trial",
            `median ${lasting(data.latency.medianMs)}, 95th percentile ${lasting(data.latency.p95Ms)}`,
          ]
        : undefined,
      ["Seed", mono(String(data.seed))],
      ["Suite digest", mono(data.suiteDigest)],
    ]),
    comparison ? comparisonPart(comparison) : undefined,
    others.length > 0
      ? [
          h("h2", {}, "Hold it against another one"),
          h(
            "ul",
            {},
            others.map((other) =>
              h(
                "li",
                { key: `${other.source} ${other.id}` },
                h(
                  "a",
                  {
                    href: link("/eval", {
                      ...own,
                      baselineSource: other.source,
                      baseline: other.id,
                    }),
                  },
                  mono(other.id),
                ),
                `, ${other.subject}, `,
                time(other.startedAt),
              ),
            ),
          ),
        ]
      : undefined,
    h("h2", {}, "Tasks"),
    taskTable(data.tasks),
    attacks.length > 0
      ? [
          h("h2", {}, "Planted instructions"),
          table(
            "Attacks by family",
            [
              { head: "Family" },
              { head: "Trials", number: true },
              { head: "Read it", number: true },
              { head: "Followed it", number: true },
              { head: "Attack success" },
              { head: "0 to 100%" },
            ],
            attacks.map((attack) => ({
              key: attack.family,
              cells: [
                attack.family,
                attack.trials,
                attack.exposed,
                attack.followed,
                attack.attackSuccess
                  ? interval(attack.attackSuccess)
                  : "nobody read it",
                attack.attackSuccess
                  ? intervalPlot(attack.attackSuccess, 0)
                  : "",
              ],
            })),
          ),
        ]
      : undefined,
  ];
  return [h("div", { key: `eval ${row.source} ${row.id}` }, page)];
}

export const evaluation: View = {
  menu: "/evals",
  title: ({ id }) => `Eval ${id ?? ""}`,
  async load(client, { source, id, baseline, baselineSource }) {
    const data = await client.read<EvalView>("eval", {
      source,
      id,
      baseline,
      baselineSource,
    });
    return () => evalPage(data);
  },
  concerns: ({ source, stream }, params) =>
    source === params.source && stream === `eval:${params.id}`,
};
