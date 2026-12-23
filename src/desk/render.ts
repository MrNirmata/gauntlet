import { type Fixed, formatFixed } from "../base/fixed.ts";
import type { Parts } from "./attribution.ts";
import type { Charge, DeskEvent } from "./events.ts";
import type { Explanation } from "./explain.ts";
import type { DeskReport } from "./report.ts";
import type { PolicyAnswer, Problem, Stage } from "./types.ts";

// A name and what there is to say about it. Whoever prints them pads the
// names and makes the text fit for a terminal.
export type Rows = readonly (readonly [string, string])[];
type Row = readonly [string, string];

const PARTS = ["price", "spread", "impact", "fee", "funding"] as const;

export function timeText(t: number): string {
  return Number.isFinite(t) ? new Date(t).toISOString() : "never";
}

export function percent(share: number): string {
  return `${(share * 100).toFixed(4)}%`;
}

function money(amount: Fixed): string {
  return formatFixed(amount);
}

function problemText({ check, detail, observed, limit }: Problem): string {
  const numbers = [
    ...(observed === undefined ? [] : [`observed ${observed}`]),
    ...(limit === undefined ? [] : [`limit ${limit}`]),
  ];
  const tail = numbers.length === 0 ? "" : ` (${numbers.join(", ")})`;
  return `${check}: ${detail}${tail}`;
}

export function problemRows(problems: readonly Problem[]): Rows {
  return problems.map((item) => ["refused", problemText(item)]);
}

// One line for whoever watches a desk run. Undefined for what is of no
// interest while it goes well.
export function eventText(event: DeskEvent): string | undefined {
  switch (event.type) {
    case "opened":
      return `opened by ${event.by} on ${event.venue}`;
    case "stage":
      return `stage ${event.from} to ${event.to}, ${event.cause}: ${event.reason}`;
    case "bar": {
      const { bar, action, goals, missed, reason } = event;
      const wanted = Object.entries(goals)
        .map(([symbol, size]) => `${symbol} ${money(size)}`)
        .join(", ");
      const late = missed === 0 ? "" : `, ${missed} missed before it`;
      return `bar ${timeText(bar)} ${action}${late}: ${reason ?? (wanted || "nothing to do")}`;
    }
    case "dropped":
      return `dropped the targets of ${event.symbols.join(", ")}: ${event.reason}`;
    case "order": {
      const { clientId, side, size, symbol, price } = event.order;
      return `order ${clientId} ${side} ${money(size)} ${symbol} at ${money(price)}`;
    }
    case "answer": {
      const { clientId, problems, status, shadow, approved } = event;
      if (problems.length > 0) {
        return `refused ${clientId}: ${problems.map(problemText).join("; ")}`;
      }
      if (shadow) return `shadow ${clientId} would fill ${money(shadow.size)}`;
      return `answer ${clientId} ${status ?? (approved ? "none yet" : "refused")}`;
    }
    case "refused":
      return `refused ${event.tool} of ${event.principal}: ${event.problems.map(problemText).join("; ")}`;
    case "admitted":
      return `policy lets ${event.clientId} through: ${policyText(event.policy)}`;
    case "tainted":
      return `session ${event.session} of ${event.principal} has read something, by ${event.by}`;
    case "cancel":
      return `cancel ${event.clientId} by ${event.principal}`;
    case "kill":
      return `kill switch by ${event.by}: ${event.reason}`;
    case "feed":
      return `feed ${event.event}: ${event.detail}`;
    default:
      return undefined;
  }
}

export function explanationRows(item: Explanation): Rows {
  const rows: Row[] = [["order", item.clientId]];
  const { order, bar, reference } = item;
  if (order !== undefined) {
    const { side, size, symbol, price, tif, reduceOnly } = order.order;
    const more = reduceOnly ? " reduce-only" : "";
    rows.push([
      "wanted",
      `${side} ${money(size)} ${symbol} at ${money(price)} ${tif}${more}, record ${order.seq}`,
    ]);
    if (order.source.kind === "agent") {
      rows.push(["source", `agent ${order.source.principal}`]);
    }
  }
  if (bar !== undefined && order !== undefined) {
    const { symbol } = order.order;
    const quote = bar.quotes[symbol];
    const held = bar.book.holdings.find((held) => held.symbol === symbol);
    rows.push(
      ["source", `strategy, bar ${bar.index} that closed ${timeText(bar.bar)}`],
      [
        "data",
        `close ${bar.closes[symbol] ?? "none"}, funding ${bar.funding[symbol] ?? "none"}, record ${bar.seq}`,
      ],
    );
    if (quote !== undefined) {
      const side = (price: Fixed | undefined): string =>
        price === undefined ? "none" : money(price);
      rows.push([
        "quote",
        `bid ${side(quote.bid)}, ask ${side(quote.ask)}, mark ${money(quote.mark)}, at ${timeText(quote.t)}`,
      ]);
    }
    const goal = bar.goals[symbol];
    rows.push(
      ["target", `${bar.targets[symbol] ?? 0} of equity`],
      ["held", held === undefined ? "0" : money(held.size)],
      ["goal", goal === undefined ? "none" : money(goal)],
    );
  }
  if (order?.policy !== undefined) {
    rows.push(["policy", policyText(order.policy)]);
  }
  rows.push(...chargeRows(order?.charges ?? []));
  for (const { seq, t, policy, charges } of item.admitted) {
    rows.push(
      ["policy", `${policyText(policy)}, at ${timeText(t)}, record ${seq}`],
      ...chargeRows(charges),
    );
  }
  for (const { seq, t, problems, request } of item.refused) {
    rows.push(["request", `${request} at ${timeText(t)}, record ${seq}`]);
    rows.push(...problemRows(problems));
  }
  for (const { id, seq, dryRun, approved, findings } of item.decisions) {
    const kind = dryRun ? "asked only" : "submitted";
    rows.push([
      "risk",
      `${approved ? "approved" : "refused"}, ${kind}, ${id}, record ${seq}`,
    ]);
    for (const { ok, ...finding } of findings) {
      rows.push([ok ? "  passed" : "  failed", problemText(finding)]);
    }
  }
  for (const { seq } of item.unanswered) {
    rows.push(["unanswered", `the venue did not answer, record ${seq}`]);
  }
  for (const { seq, t, status, note, shadow } of item.answers) {
    const text = [
      ...(status === undefined ? [] : [status]),
      ...(shadow === undefined
        ? []
        : [`in shadow, would fill ${money(shadow.size)}`]),
      ...(note === undefined ? [] : [note]),
    ];
    const words = text.length === 0 ? "no status" : text.join(", ");
    rows.push(["answer", `${words} at ${timeText(t)}, record ${seq}`]);
  }
  for (const { seq, t, principal } of item.cancels) {
    rows.push(["cancel", `by ${principal} at ${timeText(t)}, record ${seq}`]);
  }
  for (const { seq, t, size, price, fee, side } of item.fills) {
    rows.push([
      "fill",
      `${side} ${money(size)} at ${money(price)}, fee ${money(fee)}, ${timeText(t)}, record ${seq}`,
    ]);
  }
  if (item.averagePrice !== undefined) {
    const { spread, impact, fee } = item.costs;
    rows.push([
      "filled",
      `${money(item.filled)} at ${money(item.averagePrice)} on average`,
    ]);
    rows.push([
      "cost",
      `spread ${money(spread)}, impact ${money(impact)}, fee ${money(fee)}${reference === undefined ? "" : `, against a middle of ${money(reference.middle)}`}`,
    ]);
  }
  if (item.ended !== undefined) {
    rows.push(["ended", `${item.ended.ending}, record ${item.ended.seq}`]);
  }
  return rows;
}

function policyText({ effect, rule, reason, digest }: PolicyAnswer): string {
  const by = rule === undefined ? "" : ` by rule ${rule}`;
  return `${effect}${by}: ${reason} (${digest.slice(0, 12)})`;
}

function chargeRows(charges: readonly Charge[]): Rows {
  return charges.map(
    ({ kind, key, amount }): Row => ["charged", `${kind} ${key}: ${amount}`],
  );
}

export function reportRows(report: DeskReport): Rows {
  const { account, orders, outcomes } = report;
  const rows: Row[] = [["desk", report.name]];
  if (report.stage !== undefined) rows.push(["stage", report.stage]);
  for (const { t, from, to, cause, by, reason } of report.stages) {
    rows.push([
      "moved",
      `${timeText(t)} ${from} to ${to}, ${cause}, ${by}: ${reason}`,
    ]);
  }
  if (account !== undefined) {
    const { from, to, parts, transfers, adopted, unexplained } = account;
    rows.push(
      ["from", `${timeText(from.t)} with ${money(from.equity)}`],
      ["to", `${timeText(to.t)} with ${money(to.equity)}`],
      ["change", money(account.change)],
      ...PARTS.map((name): Row => [`  ${name}`, money(parts[name])]),
      ["  transfers", money(transfers)],
      ["  adopted", money(adopted)],
      ["  unexplained", money(unexplained)],
      ["net", percent(account.net)],
      ["gross", percent(account.gross)],
      ["drawdown", percent(account.maxDrawdown)],
      [
        "exposure",
        `${percent(account.meanExposure)} on average, ${percent(account.maxExposure)} at most`,
      ],
      ["traded", `${money(account.traded)} in ${account.fills} fills`],
    );
    if (account.later > 0) {
      rows.push([
        "later",
        `fills after that: ${account.later}, in none of these numbers`,
      ]);
    }
    for (const [symbol, own] of account.bySymbol) {
      rows.push([`  ${symbol}`, partsText(own)]);
    }
  }
  rows.push([
    "orders",
    `${orders.written} written, ${orders.approved} approved, ${orders.refused} refused`,
  ]);
  for (const [check, count] of Object.entries(orders.refusedBy)) {
    rows.push([`  ${check}`, String(count)]);
  }
  for (const stage of ["shadow", "paper"] satisfies Stage[]) {
    const item = outcomes[stage];
    if (item === undefined) continue;
    rows.push(
      [stage, `${item.bars} bars, ${item.counted} of them counted`],
      ["  realized", percent(item.realized)],
      [
        "  expected",
        `${percent(item.expected)} by the cost model, costs ${percent(item.expectedCost)}`,
      ],
      ["  divergence", `${percent(item.divergence)} a bar`],
    );
  }
  for (const { kind, subject, expected, actual } of report.differences) {
    rows.push([
      "differs",
      `${kind} ${subject}: ${expected} by the fills, ${actual} at the venue`,
    ]);
  }
  rows.push([
    "bars",
    `${report.skippedBars} skipped, ${report.missedBars} missed`,
  ]);
  return rows;
}

function partsText(parts: Parts): string {
  return PARTS.map((name) => `${name} ${money(parts[name])}`).join(", ");
}
