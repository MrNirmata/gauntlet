import type {
  Page,
  ResearchView,
  StrategyRow,
  StudyView,
  TrialRow,
} from "../types.ts";
import {
  absentNote,
  count,
  empty,
  facts,
  mono,
  note,
  pager,
  percent,
  state,
  table,
  time,
} from "./format.ts";
import { link, type Params, type View } from "./router.ts";
import { type Child, h, type Loose } from "./tree.ts";

// A Sharpe ratio never stands without the number of tries that it is the best
// of, and what a gate refused comes before what looks good.

const HOW =
  "gauntlet research run <study.json>\ngauntlet console --state <dir>";

function verdict(passed: number, strategies: number): Loose {
  return passed === 0
    ? state("bad", strategies === 1 ? "rejected" : `all ${strategies} rejected`)
    : state("ask", `${passed} of ${strategies} passed`);
}

function researchPage(data: ResearchView): readonly Child[] {
  const { studies, ledgers, absent } = data;
  const page: Loose = [
    h("h1", {}, "Research"),
    absentNote(absent),
    studies.length === 0
      ? empty(
          "No study has left results in these directories. They are found by their bundles directory.",
          HOW,
        )
      : table(
          "Studies, the newest first",
          [
            { head: "Results" },
            { head: "Verdict" },
            { head: "Data" },
            { head: "Trials counted", number: true },
            { head: "Made" },
          ],
          studies.map((item) => ({
            key: item.id,
            cells: [
              item.problem === undefined
                ? h("a", { href: link("/study", { id: item.id }) }, item.dir)
                : item.dir,
              item.problem === undefined
                ? verdict(item.passed, item.strategies)
                : [state("bad", "cannot be read"), `: ${item.problem}`],
              item.dataset ?? "",
              item.trials === undefined ? "" : count(item.trials),
              item.createdAt === undefined ? "" : time(item.createdAt),
            ],
          })),
        ),
    h("h2", {}, "Ledgers of trials"),
    ledgers.length === 0
      ? h(
          "p",
          {},
          "No ledger of trials is in these directories. Without it nobody can check how much was tried before a result.",
        )
      : [
          table(
            "Ledgers of trials",
            [
              { head: "Ledger" },
              { head: "Trials", number: true },
              { head: "Holdouts opened", number: true },
            ],
            ledgers.map((ledger) => ({
              key: ledger.source,
              cells: [
                h(
                  "a",
                  { href: link("/journal", { source: ledger.source }) },
                  ledger.dir,
                ),
                count(ledger.trials),
                count(ledger.holdouts),
              ],
            })),
          ),
          h("p", {}, h("a", { href: "/trials" }, "Every trial")),
        ],
  ];
  return [h("div", {}, page)];
}

const ratio = (value: number | undefined): string =>
  value === undefined ? "not recorded" : value.toFixed(2);

const share = (value: number | undefined): string =>
  value === undefined ? "not recorded" : percent(value);

function strategyPart(row: StrategyRow): Child {
  const { strategy, gates, metrics, problems } = row;
  const failed = gates.filter((gate) => !gate.passed);
  return h(
    "section",
    { key: strategy },
    h("h2", {}, strategy),
    h(
      "p",
      {},
      row.passed
        ? state("ask", `passed all ${gates.length} gates of this bundle`)
        : state("bad", "rejected"),
      failed.length > 0
        ? ` by ${failed.map((gate) => gate.gate).join(", ")}`
        : undefined,
    ),
    problems.map((problem) => note("bad", `${problem}.`)),
    facts([
      ["Parameters", mono(row.params)],
      [
        "Sharpe ratio, a year, after costs",
        `${ratio(metrics.sharpe)}, the best of its grid on this same sample, so too high by the luck of being chosen. ${count(row.trials)} trials are on the ledger`,
      ],
      ["Before costs", ratio(metrics.grossSharpe)],
      ["Return a year", share(metrics.returnPerYear)],
      ["Drawdown", share(metrics.maxDrawdown)],
      [
        "Sample",
        metrics.years === undefined
          ? "not recorded"
          : `${metrics.years.toFixed(2)} years, ${count(metrics.trades ?? 0)} trades`,
      ],
      ["Assumed costs", row.costs],
    ]),
    table(
      `Gates of ${strategy}, the failed ones first`,
      [
        { head: "Gate" },
        { head: "Verdict" },
        { head: "Observed" },
        { head: "Required" },
        { head: "Why" },
      ],
      [...failed, ...gates.filter((gate) => gate.passed)].map(
        (gate, index) => ({
          key: `${index} ${gate.gate}`,
          cells: [
            gate.gate,
            gate.passed ? state("good", "pass") : state("bad", "fail"),
            gate.observed,
            gate.required,
            [
              gate.why,
              gate.catches === undefined
                ? undefined
                : h("div", { class: "soft" }, `It is for ${gate.catches}.`),
            ],
          ],
        }),
      ),
    ),
  );
}

function studyPage(data: StudyView): readonly Child[] {
  const { study, strategies } = data;
  const page: Loose = [
    h("h1", {}, `Study in ${study.dir}`),
    study.passed === 0
      ? note(
          "bad",
          state("bad", "Nothing passed"),
          ". There is no evidence here for trading any of it. A rejection does not say that there is no effect.",
        )
      : note(
          "ask",
          state("ask", `${study.passed} of ${study.strategies} passed`),
          ". That is evidence about the past under the assumed costs, and no more.",
        ),
    facts([
      ["Data", `${study.dataset}, from ${data.source}`],
      ["Symbols", data.symbols.join(", ")],
      ["Period", [time(data.from), " to ", time(data.to)]],
      ["Trials counted", count(study.trials ?? 0)],
      ["Made", time(study.createdAt ?? 0)],
    ]),
    h(
      "p",
      { class: "soft" },
      "This page reads what the study wrote and checks each bundle against its own digest. It does not compute the study again. This does:",
    ),
    h("pre", {}, "gauntlet research verify <study.json>"),
    strategies.map(strategyPart),
  ];
  return [h("div", {}, page)];
}

function trialsPage(data: Page<TrialRow>, params: Params): readonly Child[] {
  const { rows, older, absent } = data;
  const page: Loose = [
    h("h1", {}, "Trials"),
    h(
      "p",
      {},
      "Everything that was run and looked at. The best of many tries looks good by luck, so no ratio here is evidence.",
    ),
    absentNote(absent),
    rows.length === 0
      ? empty("No trial is in these journals.", HOW)
      : table(
          "Trials, the newest first",
          [
            { head: "Strategy" },
            { head: "Parameters" },
            { head: "Sharpe, a year", number: true },
            { head: "Bars", number: true },
            { head: "Data" },
            { head: "Recorded" },
          ],
          rows.map((row) => ({
            key: `${row.source} ${row.seq}`,
            cells: [
              h(
                "a",
                { href: link("/record", { source: row.source, seq: row.seq }) },
                row.problem === undefined ? row.strategy : `record ${row.seq}`,
              ),
              row.problem === undefined
                ? mono(row.params)
                : [state("bad", "cannot be read"), `: ${row.problem}`],
              row.sharpe === undefined ? "" : row.sharpe.toFixed(2),
              row.problem === undefined ? count(row.bars) : "",
              mono(row.dataset.slice(0, 19)),
              time(row.ts),
            ],
          })),
        ),
    pager("/trials", params, older),
  ];
  return [h("div", {}, page)];
}

export const research: View = {
  menu: "/research",
  title: () => "Research",
  async load(client) {
    const data = await client.read<ResearchView>("research");
    return () => researchPage(data);
  },
  concerns: ({ stream }) => stream.startsWith("evidence:"),
};

export const study: View = {
  menu: "/research",
  title: () => "Study",
  async load(client, { id }) {
    const data = await client.read<StudyView>("study", { id });
    return () => studyPage(data);
  },
  concerns: () => false,
};

export const trials: View = {
  menu: "/research",
  title: () => "Trials",
  async load(client, { cursor }) {
    const data = await client.read<Page<TrialRow>>("trials", { cursor });
    return () => trialsPage(data, cursor === undefined ? {} : { cursor });
  },
  concerns: ({ stream }) => stream.startsWith("evidence:"),
};
