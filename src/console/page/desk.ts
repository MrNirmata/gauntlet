import type {
  DeskRow,
  DeskView,
  OrderRow,
  OrderView,
  Page,
  StageInfo,
} from "../types.ts";
import { equityChart } from "./chart.ts";
import {
  absentNote,
  amount,
  button,
  cents,
  count,
  empty,
  facts,
  field,
  isBusy,
  mono,
  note,
  outcome,
  pager,
  percent,
  state,
  table,
  time,
  word,
} from "./format.ts";
import { link, type Params, type Ui, type View } from "./router.ts";
import { type Child, type Element, h, type Loose } from "./tree.ts";
import { killNote } from "./waiting.ts";

const killState = ({ kill }: DeskRow): Element =>
  kill.engaged
    ? state("bad", "engaged")
    : kill.requested
      ? state("ask", "requested")
      : state("good", "released");

const stageText = (stage: StageInfo | undefined): string =>
  stage
    ? `${stage.stage}${stage.mode === "replay" ? ", in a replay and not at a live market" : ""}`
    : "not recorded";

function desksPage(data: Page<DeskRow>): readonly Child[] {
  const { rows, absent } = data;
  const page: Loose = [
    h("h1", {}, "Desks"),
    absentNote(absent),
    rows.length === 0
      ? empty(
          "No desk and no risk gate is in these journals.",
          "gauntlet console demo",
        )
      : table(
          "Desks and their risk gates",
          [
            { head: "Desk" },
            { head: "Kill switch" },
            { head: "Stage" },
            { head: "Equity", number: true },
            { head: "Drawdown", number: true },
            { head: "Decisions", number: true },
            { head: "Approved", number: true },
            { head: "Last record" },
          ],
          rows.map((row) => ({
            key: `${row.source} ${row.name}`,
            cells: [
              h(
                "a",
                { href: link("/desk", { source: row.source, name: row.name }) },
                row.name,
              ),
              killState(row),
              stageText(row.stage),
              row.equity === undefined ? "" : cents(row.equity),
              row.drawdown === undefined
                ? ""
                : percent(Number(row.drawdown), 2),
              count(row.decisions),
              count(row.approvals),
              time(row.updatedAt),
            ],
          })),
        ),
  ];
  return [h("div", {}, page)];
}

export const desks: View = {
  menu: "/desks",
  title: () => "Desks",
  async load(client) {
    const data = await client.read<Page<DeskRow>>("desks");
    return () => desksPage(data);
  },
  concerns: ({ stream }) => /^(?:risk|desk):/.test(stream),
};

function orderTable(
  { rows, older }: Page<OrderRow>,
  own: { readonly source: string; readonly name: string },
  params: Params,
): Loose {
  const isRefused = params.refused === "1";
  return [
    h(
      "nav",
      { class: "filter", "aria-label": "Which orders" },
      h(
        "a",
        {
          href: link("/desk", own),
          "aria-current": isRefused ? undefined : "true",
        },
        "Every decision",
      ),
      h(
        "a",
        {
          href: link("/desk", { ...own, refused: 1 }),
          "aria-current": isRefused ? "true" : undefined,
        },
        "Refused",
      ),
    ),
    rows.length === 0
      ? h(
          "p",
          { class: "soft" },
          isRefused ? "The gate refused no order." : "No order was asked for.",
        )
      : table(
          "Orders the gate decided on, the newest first",
          [
            { head: "Order" },
            { head: "Decision" },
            { head: "Side" },
            { head: "Symbol" },
            { head: "Size", number: true },
            { head: "Price", number: true },
            { head: "Failed checks" },
            { head: "Time" },
          ],
          rows.map((row) => ({
            key: String(row.seq),
            cells: [
              h(
                "a",
                { href: link("/order", { ...own, seq: row.seq }) },
                mono(row.clientId),
              ),
              [
                row.approved
                  ? state("good", "approved")
                  : state("bad", "refused"),
                row.dryRun ? ", asked only" : "",
              ],
              row.side,
              row.symbol,
              amount(row.size),
              amount(row.price),
              row.failed.join(", "),
              time(row.ts),
            ],
          })),
        ),
    pager("/desk", params, older),
  ];
}

function killForm(data: DeskView, ui: Ui): Loose {
  const { source, name, kill } = data.desk;
  const key = `kill ${source} ${name}`;
  const reason = ui.draft(key).trim();
  const release = `gauntlet risk release ${word(data.dir, "journal")} --name ${word(name, "name")} --by <person>`;
  if (kill.engaged) {
    return [
      data.holding.length > 0
        ? [
            h("p", {}, "It cannot be released while this holds:"),
            h(
              "ul",
              {},
              data.holding.map((text) => h("li", {}, text)),
            ),
          ]
        : h("p", {}, "Nothing in the journal holds against a release."),
      h(
        "p",
        {},
        "This page cannot release it. That is done on the command line:",
      ),
      h("pre", {}, release),
    ];
  }
  return h(
    "details",
    { class: "stop" },
    h("summary", {}, "Engage the kill switch"),
    h(
      "p",
      {},
      `The gate then approves no order, and what is open is cancelled, stop orders included. Positions stay open unless flattenOnKill is set. It goes on record with your name, ${ui.by}. This page cannot release it. gauntlet risk release does.`,
    ),
    field(ui, key, "Reason, which is needed"),
    button(
      "Engage the kill switch",
      () =>
        ui.act(key, `desk ${name}`, {
          kind: "kill",
          source,
          name,
          reason: ui.draft(key).trim(),
        }),
      { disabled: isBusy(ui, key) || reason === "", class: "danger" },
    ),
    outcome(ui, key),
  );
}

const isMoney = (name: string): boolean =>
  /Notional|Exposure|DailyLoss|Floor/.test(name);

function deskPage(
  data: DeskView,
  orders: Page<OrderRow>,
  params: Params,
  ui: Ui,
): readonly Child[] {
  const { desk, pending } = data;
  const { source, name, stage } = desk;
  const maxDrawdown = Number(
    data.limits.find((limit) => limit.name === "maxDrawdown")?.value,
  );
  const page: Loose = [
    h("h1", {}, `Desk ${name}`),
    killNote(desk),
    h("h2", {}, "Kill switch"),
    h("p", {}, killState(desk)),
    killForm(data, ui),
    h("h2", {}, "Stage"),
    facts([
      ["Stage", stageText(stage)],
      stage?.since === undefined ? undefined : ["Since", time(stage.since)],
      stage?.by === undefined
        ? undefined
        : ["By", `${stage.by}, ${stage.cause}: ${stage.reason}`],
      stage?.evidence === undefined
        ? undefined
        : ["Evidence", mono(stage.evidence)],
    ]),
    h(
      "p",
      { class: "soft" },
      "The stage is changed with gauntlet desk promote and gauntlet desk demote, and never here.",
    ),
    data.stages.length > 1
      ? h(
          "details",
          {},
          h("summary", {}, `How it got there, ${data.stages.length} changes`),
          table(
            "Changes of the stage, the newest first",
            [
              { head: "Stage" },
              { head: "Since" },
              { head: "By" },
              { head: "Cause" },
              { head: "Reason" },
              { head: "Record", number: true },
            ],
            data.stages.map((item) => ({
              key: String(item.seq),
              cells: [
                item.stage,
                item.since === undefined ? "" : time(item.since),
                item.by,
                item.cause,
                item.reason,
                h(
                  "a",
                  { href: link("/record", { source, seq: item.seq }) },
                  item.seq,
                ),
              ],
            })),
          ),
        )
      : undefined,
    h("h2", {}, "Equity"),
    facts([
      ["Equity", desk.equity === undefined ? "" : cents(desk.equity)],
      ["Peak", data.peak === undefined ? "" : cents(data.peak)],
      [
        "Drawdown",
        desk.drawdown === undefined ? "" : percent(Number(desk.drawdown), 2),
      ],
      [
        "Lost since 00:00 UTC",
        data.dailyLoss === undefined ? "" : cents(data.dailyLoss),
      ],
    ]),
    equityChart(
      data.curve,
      Number.isFinite(maxDrawdown) ? maxDrawdown : undefined,
    ),
    data.curveMerged
      ? h(
          "p",
          { class: "soft" },
          "The curve is longer than the chart. Of each stretch the lowest and the highest point are kept.",
        )
      : undefined,
    h("h2", {}, "Positions"),
    data.positions.length === 0
      ? h("p", { class: "soft" }, "None on record.")
      : table(
          "Positions at the last record of the equity",
          [
            { head: "Symbol" },
            { head: "Size", number: true },
            { head: "Mark", number: true },
            { head: "Notional", number: true },
          ],
          data.positions.map((item) => ({
            key: item.symbol,
            cells: [
              item.symbol,
              amount(item.size),
              amount(item.mark),
              cents(item.notional),
            ],
          })),
        ),
    data.openOrders.length === 0
      ? undefined
      : table(
          "Open orders",
          [
            { head: "Order" },
            { head: "Side" },
            { head: "Symbol" },
            { head: "Open size", number: true },
            { head: "Price", number: true },
            { head: "Venue" },
          ],
          data.openOrders.map((item) => ({
            key: item.id,
            cells: [
              mono(item.id),
              item.side,
              item.symbol,
              amount(item.size),
              amount(item.price),
              item.confirmed
                ? "has shown it"
                : "has not confirmed it, by the journal",
            ],
          })),
        ),
    data.breaches.length > 0
      ? note("bad", "Over a limit without an order: ", data.breaches.join(", "))
      : undefined,
    data.differences.length > 0
      ? note(
          "bad",
          "The books and the venue differ: ",
          data.differences.join(", "),
        )
      : undefined,
    h("h2", {}, "Orders"),
    orderTable(orders, { source, name }, params),
    data.turnedAway.length === 0
      ? undefined
      : table(
          "Requests of agents that did not get to the gate, the newest first",
          [
            { head: "Record", number: true },
            { head: "Agent of" },
            { head: "Tool" },
            { head: "Why" },
            { head: "What was asked" },
            { head: "Time" },
          ],
          data.turnedAway.map((item) => ({
            key: String(item.seq),
            cells: [
              h(
                "a",
                { href: link("/record", { source, seq: item.seq }) },
                item.seq,
              ),
              item.principal,
              mono(item.tool),
              item.problems.join("; "),
              mono(item.request),
              time(item.ts),
            ],
          })),
        ),
    h("h2", {}, "Limits in force"),
    pending
      ? note(
          "ask",
          state("ask", "A change is waiting"),
          ` by ${pending.by}, due `,
          time(pending.due),
          `. It loosens ${pending.looser.join(", ")}.`,
        )
      : undefined,
    h(
      "p",
      { class: "soft" },
      "Digest ",
      mono(data.limitsDigest ?? "none"),
      ". Limits are changed in the limits file, which gauntlet risk check-limits reads, and never here.",
    ),
    h(
      "details",
      {},
      h("summary", {}, `${data.limits.length} limits and settings`),
      table(
        "Limits and settings",
        [{ head: "Name" }, { head: "Value", number: true }],
        data.limits.map((limit) => ({
          key: limit.name,
          cells: [
            mono(limit.name),
            isMoney(limit.name) ? amount(limit.value) : limit.value,
          ],
        })),
      ),
    ),
  ];
  return [h("div", { key: `desk ${source} ${name}` }, page)];
}

export const desk: View = {
  menu: "/desks",
  title: ({ name }) => `Desk ${name ?? ""}`,
  async load(client, { source, name, cursor, refused }) {
    const own = { source, name };
    const [data, orders] = await Promise.all([
      client.read<DeskView>("desk", own),
      client.read<Page<OrderRow>>("orders", { ...own, cursor, refused }),
    ]);
    const params = {
      source: data.desk.source,
      name: data.desk.name,
      ...(refused === undefined ? {} : { refused }),
      ...(cursor === undefined ? {} : { cursor }),
    };
    return (ui) => deskPage(data, orders, params, ui);
  },
  concerns: ({ source, stream }, params) =>
    source === params.source &&
    (stream === `risk:${params.name}` || stream === `desk:${params.name}`),
};

function orderPage(data: OrderView, name: string): readonly Child[] {
  const { order, findings, chain } = data;
  const { source, seq } = order;
  const page: Loose = [
    h("h1", {}, "Order ", mono(order.clientId)),
    facts([
      [
        "Order",
        `${order.side} ${amount(order.size)} ${order.symbol} at ${amount(order.price)}, ${order.tif}${order.reduceOnly ? ", reduce only" : ""}`,
      ],
      [
        "Decision",
        order.approved ? state("good", "approved") : state("bad", "refused"),
      ],
      order.dryRun
        ? ["Sent", "No. The gate was asked and nothing was sent"]
        : undefined,
      ["Desk", h("a", { href: link("/desk", { source, name }) }, name)],
      ["Decided", time(order.ts)],
      ["Limits digest", mono(data.limitsDigest)],
    ]),
    h("h2", {}, "How it came to be, and what became of it"),
    table(
      "The records about this order, in order",
      [
        { head: "Record" },
        { head: "What" },
        { head: "What it says" },
        { head: "Time" },
      ],
      chain.map((item) => ({
        key: String(item.seq),
        cells: [
          h(
            "a",
            { href: link("/record", { source, seq: item.seq }) },
            item.seq,
          ),
          item.what,
          item.line,
          time(item.ts),
        ],
      })),
    ),
    data.chainCut
      ? note(
          "ask",
          `The end of the order is not among the ${count(data.chainCut)} records after the decision, and the search stopped there.`,
        )
      : undefined,
    h("h2", {}, "What the gate checked"),
    table(
      "Checks",
      [
        { head: "Check" },
        { head: "Result" },
        { head: "Observed", number: true },
        { head: "Limit", number: true },
        { head: "Detail" },
      ],
      findings.map((item) => ({
        key: item.check,
        cells: [
          mono(item.check),
          item.ok ? state("good", "ok") : state("bad", "failed"),
          item.observed,
          item.limit,
          item.detail,
        ],
      })),
    ),
    h(
      "details",
      {},
      h("summary", {}, "What the decision was made on"),
      h(
        "pre",
        { tabindex: 0, role: "region", "aria-label": "Inputs" },
        data.inputs,
      ),
    ),
  ];
  return [h("div", { key: `order ${source} ${seq}` }, page)];
}

export const order: View = {
  menu: "/desks",
  title: () => "Order",
  async load(client, { source, name, seq }) {
    const data = await client.read<OrderView>("order", { source, name, seq });
    return () => orderPage(data, name ?? "");
  },
  concerns: ({ source, stream }, params) =>
    source === params.source &&
    (stream === `risk:${params.name}` || stream === `desk:${params.name}`),
};
