import type { Page, RunRow, RunView, TimelineItem, Usage } from "../types.ts";
import {
  absentNote,
  block,
  button,
  count,
  decision,
  empty,
  facts,
  field,
  isBusy,
  lasting,
  money,
  mono,
  note,
  outcome,
  pager,
  runState,
  table,
  time,
} from "./format.ts";
import { link, type Params, type Ui, type View } from "./router.ts";
import { type Child, type Element, h, type Loose } from "./tree.ts";
import { questionCard } from "./waiting.ts";

const tokens = (usage: Usage | undefined): string =>
  usage ? `${count(usage.inputTokens)} / ${count(usage.outputTokens)}` : "";

function runsPage(data: Page<RunRow>, params: Params): readonly Child[] {
  const { rows, older, absent } = data;
  return [
    h("h1", {}, "Runs"),
    ...(absentNote(absent) as Child[]),
    rows.length === 0
      ? empty("No agent has run yet.", 'gauntlet agent run agent.json "<task>"')
      : table(
          "Runs, the newest first",
          [
            { head: "Run" },
            { head: "Status" },
            { head: "Agent" },
            { head: "Task" },
            { head: "Started" },
            { head: "Steps", number: true },
            { head: "Calls", number: true },
            { head: "Tokens in / out", number: true },
            { head: "Cost", number: true },
          ],
          rows.map((row) => ({
            key: `${row.source} ${row.id}`,
            cells: [
              h(
                "a",
                { href: link("/run", { source: row.source, id: row.id }) },
                mono(row.id),
              ),
              [
                runState(row.status),
                row.stop && row.status !== "completed" ? `, ${row.stop}` : "",
              ],
              row.agent,
              row.problem === undefined
                ? h("span", { class: "task" }, row.task)
                : `cannot be read: ${row.problem}`,
              time(row.startedAt),
              row.steps,
              row.toolCalls,
              tokens(row.usage),
              money(row.costUsd),
            ],
          })),
        ),
    ...([pager("/runs", params, older)].filter(Boolean) as Child[]),
  ];
}

export const runs: View = {
  menu: "/runs",
  title: () => "Runs",
  async load(client, { cursor }) {
    const data = await client.read<Page<RunRow>>("runs", { cursor });
    return () => runsPage(data, cursor === undefined ? {} : { cursor });
  },
  concerns: ({ stream, type }) =>
    stream.startsWith("run:") && !type.startsWith("lease."),
};

const LIMITS: readonly (readonly [string, string])[] = [
  ["maxSteps", "steps"],
  ["maxToolCalls", "tool calls"],
  ["maxInputTokens", "tokens in"],
  ["maxOutputTokens", "tokens out"],
];

function limitText(limits: RunView["limits"]): string {
  const parts = LIMITS.flatMap(([name, word]) => {
    const value = limits[name];
    return typeof value === "number" ? [`${count(value)} ${word}`] : [];
  });
  const { maxCostUsd, maxWallMs } = limits;
  if (typeof maxCostUsd === "number") parts.push(money(maxCostUsd));
  if (typeof maxWallMs === "number") parts.push(lasting(maxWallMs));
  return parts.length === 0 ? "none" : parts.join(", ");
}

// A new step begins with what is sent to the model.
const isStep = (item: TimelineItem): boolean => item.type === "step.started";

function itemRow(source: string, item: TimelineItem): Element {
  const { seq, call, tool, usage, ms } = item;
  const more: Loose = [
    item.decision ? decision(item.decision) : undefined,
    item.child === undefined
      ? undefined
      : h(
          "p",
          {},
          h(
            "a",
            { href: link("/run", { source, id: item.child }) },
            "The run it started",
          ),
        ),
    item.blocks.map((part) => block(part, { source, seq })),
  ];
  return h(
    "li",
    {
      key: String(seq),
      class: isStep(item)
        ? "item step"
        : item.type.startsWith("lease.")
          ? "item quiet"
          : "item",
    },
    h(
      "div",
      { class: "head" },
      time(item.ts),
      h(
        "a",
        { href: link("/record", { source, seq }), class: "type" },
        item.type,
      ),
      h(
        "span",
        { class: "line" },
        call !== undefined && tool !== undefined && !item.line.includes(tool)
          ? `${tool}: ${item.line}`
          : item.line,
      ),
      ms === undefined ? undefined : h("span", { class: "soft" }, lasting(ms)),
      usage !== undefined && usage.cachedInputTokens > 0
        ? h(
            "span",
            { class: "soft" },
            `${count(usage.cachedInputTokens)} of the tokens in were cached`,
          )
        : undefined,
    ),
    more,
  );
}

function runPage(data: RunView, ui: Ui): readonly Child[] {
  const { run, items, questions, earlier, latest, limits } = data;
  const { source, id } = run;
  const key = `cancel ${source} ${id}`;
  const own = { source, id };
  const pages = (where: string): Loose =>
    earlier === undefined && latest
      ? undefined
      : h(
          "nav",
          { class: "pager", "aria-label": `Pages ${where}`, key: where },
          earlier === undefined
            ? undefined
            : h(
                "a",
                { href: link("/run", { ...own, before: earlier }) },
                "Earlier records",
              ),
          latest
            ? undefined
            : h("a", { href: link("/run", own) }, "The latest records"),
        );
  const page: Loose = [
    h("h1", {}, "Run ", mono(id)),
    facts([
      ["Status", [runState(run.status), run.stop ? `, ${run.stop}` : ""]],
      run.detail ? ["Detail", run.detail] : undefined,
      ["Agent", run.agent],
      ["For", run.principal],
      run.parent
        ? [
            "Started by",
            [
              h(
                "a",
                { href: link("/run", { source, id: run.parent.run }) },
                mono(run.parent.run),
              ),
              `, call ${run.parent.call}`,
            ],
          ]
        : undefined,
      ["Started", time(run.startedAt)],
      [
        "Took",
        `${lasting((run.endedAt ?? run.updatedAt) - run.startedAt)}${data.waitedMs > 0 ? `, of which ${lasting(data.waitedMs)} waiting for a person` : ""}`,
      ],
      ["Steps", run.steps],
      ["Tool calls", run.toolCalls],
      ["Tokens in / out", tokens(run.usage)],
      ["Cost", money(run.costUsd)],
      data.lost
        ? [
            "Lost",
            `requests without an answer, at most ${count(data.lost.inputTokens)} tokens in and ${count(data.lost.outputTokens)} out`,
          ]
        : undefined,
      ["Limits", limitText(limits)],
      ["Has read untrusted content", data.tainted ? "Yes" : "No"],
    ]),
    questions.map((question) => questionCard(question, ui)),
    h("h2", {}, "Timeline"),
    pages("above"),
    h(
      "ol",
      { class: "timeline" },
      items.map((item) => itemRow(source, item)),
    ),
    pages("below"),
    run.endedAt === undefined
      ? h(
          "details",
          { class: "stop" },
          h("summary", {}, "Cancel this run"),
          data.canAct
            ? [
                h(
                  "p",
                  {},
                  `A call that is running is told to stop. What it did already stays done. It goes on record with your name, ${ui.by}.`,
                ),
                field(ui, key, "Reason"),
                button(
                  "Cancel the run",
                  () => {
                    const reason = ui.draft(key).trim();
                    ui.act(key, `run ${id}`, {
                      kind: "cancel",
                      source,
                      run: id,
                      ...(reason === "" ? {} : { reason }),
                    });
                  },
                  { disabled: isBusy(ui, key), class: "danger" },
                ),
                outcome(ui, key),
              ]
            : note(
                "bad",
                "This journal is not at <state>/journal, so there is no way to its worker from here. Use gauntlet agent cancel",
              ),
        )
      : undefined,
  ];
  return [h("div", { key: `run ${source} ${id}` }, page)];
}

export const run: View = {
  menu: "/runs",
  title: ({ id }) => `Run ${id ?? ""}`,
  async load(client, { source, id, before }) {
    const data = await client.read<RunView>("run", { source, id, before });
    return (ui) => runPage(data, ui);
  },
  concerns: ({ source, stream, type }, params) =>
    source === params.source &&
    stream === `run:${params.id}` &&
    type !== "lease.renewed",
};
