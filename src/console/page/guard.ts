import type { GuardRow, LockoutRow, Page } from "../types.ts";
import {
  absentNote,
  block,
  count,
  empty,
  facts,
  lasting,
  mono,
  note,
  pager,
  state,
  table,
  time,
} from "./format.ts";
import { link, type Params, type View } from "./router.ts";
import { type Child, type Element, h, type Loose } from "./tree.ts";
import { lockedOut } from "./waiting.ts";

const RAN: Readonly<Record<string, string>> = {
  yes: "it ran",
  no: "it did not run",
  unknown: "nobody knows whether it ran",
};

function actionOf({ action }: GuardRow): Element {
  if (action === "forwarded") return state("good", "forwarded");
  if (action === "held") return state("ask", "held");
  return state("bad", action);
}

function outcomeText({ outcome, action }: GuardRow): Loose {
  if (!outcome) return action === "forwarded" ? "no answer on record" : "";
  const { status, ran, ms } = outcome;
  return `${status}, ${RAN[ran] ?? ran}, ${lasting(ms)}`;
}

function detail(row: GuardRow): Loose {
  const { outcome, source, seq } = row;
  return h(
    "details",
    {},
    h("summary", {}, "Why, and with what"),
    facts([
      ["Decision", row.decision],
      ["Rule", row.rule === undefined ? "none, the default" : mono(row.rule)],
      ["Reason", row.reason],
      row.stage === undefined ? undefined : ["Stopped by", row.stage],
      row.would.length > 0
        ? [
            "Only observed",
            `in enforce mode it would have been stopped by ${row.would.join(", ")}`,
          ]
        : undefined,
      ["For", row.principal],
      ["Session", mono(row.session)],
      ["After untrusted content", row.tainted ? "Yes" : "No"],
      outcome?.detail === undefined ? undefined : ["Answer", outcome.detail],
      outcome
        ? [
            "Result",
            `${count(outcome.bytes)} bytes, ${outcome.untrusted ? "untrusted" : "trusted"}${outcome.secrets > 0 ? `, ${outcome.secrets} secrets taken out` : ""}${outcome.hidden > 0 ? `, ${outcome.hidden} hidden characters` : ""}`,
          ]
        : undefined,
      [
        "Records",
        [
          h("a", { href: link("/record", { source, seq }) }, `call ${seq}`),
          outcome
            ? [
                ", ",
                h(
                  "a",
                  { href: link("/record", { source, seq: outcome.seq }) },
                  `outcome ${outcome.seq}`,
                ),
              ]
            : undefined,
        ],
      ],
    ]),
    row.args
      ? block(row.args, { source, seq })
      : h("p", { class: "soft" }, "The gateway did not record the arguments."),
    row.answers ? block(row.answers, { source, seq }) : undefined,
    row.withheld.length > 0
      ? note("plain", `Sent and not recorded: ${row.withheld.join("; ")}.`)
      : undefined,
  );
}

function guardPage(
  data: Page<GuardRow>,
  locked: Page<LockoutRow>,
  params: Params,
): readonly Child[] {
  const { rows, older, absent } = data;
  const isStopped = params.stopped === "1";
  const which = (text: string, href: string, isHere: boolean): Element =>
    h("a", { href, "aria-current": isHere ? "true" : undefined }, text);
  const page: Loose = [
    h("h1", {}, "Guard"),
    h(
      "nav",
      { class: "filter", "aria-label": "Which calls" },
      which("Every call", "/guard", !isStopped),
      which("Refused and held", link("/guard", { stopped: 1 }), isStopped),
    ),
    lockedOut(locked.rows),
    absentNote(locked.absent ?? absent),
    rows.length === 0
      ? empty(
          isStopped
            ? "The gateway has stopped no call."
            : "No call went through a gateway that this console looks at. A gateway keeps its journals in its own state directory, so name that as well.",
          "gauntlet guard -- <server>\ngauntlet console --state .gauntlet --state ~/.local/state/gauntlet/guard",
        )
      : table(
          "Calls through the gateway, the newest first",
          [
            { head: "Tool" },
            { head: "Server" },
            { head: "What happened" },
            { head: "Effect" },
            { head: "Time" },
            { head: "Outcome" },
          ],
          rows.map((row) => ({
            key: `${row.source} ${row.seq}`,
            cells:
              row.problem === undefined
                ? [
                    mono(row.tool),
                    row.server,
                    [
                      actionOf(row),
                      row.would.length > 0 ? ", observed only" : "",
                    ],
                    [row.effect, row.tainted ? ", tainted" : ""],
                    time(row.ts),
                    outcomeText(row),
                  ]
                : [
                    `record ${row.seq}`,
                    "",
                    state("bad", "cannot be read"),
                    row.problem,
                    time(row.ts),
                    "",
                  ],
            more: row.problem === undefined ? detail(row) : undefined,
          })),
        ),
    pager("/guard", params, older),
  ];
  return [h("div", {}, page)];
}

export const guard: View = {
  menu: "/guard",
  title: () => "Guard",
  async load(client, { cursor, stopped }) {
    const [data, locked] = await Promise.all([
      client.read<Page<GuardRow>>("guard", { cursor, stopped }),
      client.read<Page<LockoutRow>>("lockouts"),
    ]);
    const params = {
      ...(cursor === undefined ? {} : { cursor }),
      ...(stopped === undefined ? {} : { stopped }),
    };
    return () => guardPage(data, locked, params);
  },
  concerns: ({ stream }) => stream.startsWith("guard:"),
};
