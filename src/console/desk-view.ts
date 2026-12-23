import type { Clock } from "../base/clock.ts";
import { GauntletError, messageOf } from "../base/errors.ts";
import { type Fixed, formatFixed, mul } from "../base/fixed.ts";
import { decodeDeskEvent, deskStream } from "../desk/index.ts";
import type { JournalRecord } from "../journal/index.ts";
import { dayLoss, drawdown } from "../risk/equity.ts";
import { decodeEvent, type RiskEvent, toText } from "../risk/events.ts";
import { killFileOf, riskStream } from "../risk/index.ts";
import { readKillRequest } from "../risk/kill-file.ts";
import { holdingOf } from "../risk/offline.ts";
import { deskLink } from "./desk-book.ts";
import { recordAt } from "./guard-view.ts";
import { newestFirst } from "./paging.ts";
import type { RiskBook } from "./projection.ts";
import type { Source, Sources } from "./sources.ts";
import type {
  ChainLink,
  DeskRow,
  DeskView,
  KillInfo,
  OrderRow,
  OrderView,
  Page,
} from "./types.ts";

// A desk as its risk gate and its own stream have it. The numbers are the ones
// in the journal: nothing here asks a venue.

type Decision = Extract<RiskEvent, { readonly type: "decision" }>;

// Records after a decision that are searched for what became of the order.
const MAX_CHAIN_SEARCH = 5000;

const lines = (text: string): readonly string[] =>
  text === "" ? [] : text.split("\n");

// Undefined for a desk that has not opened its gate yet.
function bookOf(source: Source, name: string): RiskBook | undefined {
  source.journal.head();
  const { risks, desks } = source.projection;
  const book = risks.get(name);
  if (book || desks.has(name)) return book;
  throw new GauntletError(
    "not-found",
    "there is no desk and no risk gate of this name in this journal",
  );
}

export async function deskRows(source: Source): Promise<readonly DeskRow[]> {
  const rows: DeskRow[] = [];
  const { risks, desks } = source.projection;
  for (const name of new Set([...risks.keys(), ...desks.keys()])) {
    rows.push(await deskRow(source, name));
  }
  return rows;
}

async function deskRow(source: Source, name: string): Promise<DeskRow> {
  const book = source.projection.risks.get(name);
  const desk = source.projection.desks.get(name);
  const problem = book?.problem ?? desk?.problem;
  const curve = book?.state.curve;
  return {
    source: source.id,
    name,
    updatedAt: Math.max(book?.updatedAt ?? 0, desk?.updatedAt ?? 0),
    kill: await killInfo(source, book),
    ...(curve
      ? {
          equity: formatFixed(curve.equity),
          drawdown: formatFixed(drawdown(curve.peak, curve.equity)),
        }
      : {}),
    decisions: book?.state.decisions ?? 0,
    approvals: book?.state.approvals ?? 0,
    ...(desk?.stage ? { stage: desk.stage } : {}),
    ...(problem === undefined ? {} : { problem }),
  };
}

// The file next to the journal is part of the answer. Until a desk picks it
// up, the switch was asked for and is not engaged.
async function killInfo(
  source: Source,
  book: RiskBook | undefined,
): Promise<KillInfo> {
  const kill = book?.state.kill;
  const request = await readKillRequest(killFileOf(source.dir));
  return {
    engaged: kill !== undefined,
    ...(kill
      ? { by: kill.by, reason: kill.reason, at: kill.t, causes: kill.causes }
      : {}),
    ...(request ? { requested: request } : {}),
  };
}

export async function deskView(
  source: Source,
  name: string,
  clock: Clock,
): Promise<DeskView> {
  const book = bookOf(source, name);
  const desk = await deskRow(source, name);
  const state = book?.state;
  const curve = state?.curve;
  const limits = state?.limits;
  const { pending } = limits ?? {};
  return {
    desk,
    dir: source.shown,
    holding: state?.kill && limits ? holdingOf(state, clock.now()) : [],
    ...(curve
      ? {
          peak: formatFixed(curve.peak),
          dailyLoss: formatFixed(dayLoss(curve.dayStart, curve.equity)),
        }
      : {}),
    curve: book?.equity.points ?? [],
    curveMerged: book?.equity.merged ?? false,
    positions: (state?.snapshot?.holdings ?? []).map(
      ({ symbol, size, mark }) => ({
        symbol,
        size: formatFixed(size),
        mark: formatFixed(mark),
        notional: formatFixed(mul(size, mark)),
      }),
    ),
    openOrders: (state?.orders.open() ?? []).map(
      ({ order, size, inFlight }) => ({
        id: order.clientId,
        symbol: order.symbol,
        side: order.side,
        size: formatFixed(size),
        price: formatFixed(order.price),
        confirmed: !inFlight,
      }),
    ),
    limits: limits
      ? [
          ...Object.entries(limits.active.limits),
          ...Object.entries(limits.active.settings),
        ].map(([limit, value]) => ({
          name: limit,
          value:
            typeof value === "bigint"
              ? formatFixed(value as Fixed)
              : String(value),
        }))
      : [],
    ...(limits ? { limitsDigest: limits.digest } : {}),
    ...(pending
      ? {
          pending: {
            digest: pending.digest,
            by: pending.by,
            due: pending.due,
            looser: pending.looser,
          },
        }
      : {}),
    breaches: lines(state?.breaches ?? ""),
    differences: lines(state?.differences ?? ""),
    stages: (source.projection.desks.get(name)?.stages ?? [])
      .map((stage) => ({ source: source.id, ...stage }))
      .reverse(),
    turnedAway: await turnedAway(source, name),
  };
}

async function turnedAway(
  source: Source,
  name: string,
): Promise<DeskView["turnedAway"]> {
  const seqs = source.projection.desks.get(name)?.turnedAway ?? [];
  const rows: DeskView["turnedAway"][number][] = [];
  for (const seq of seqs.toReversed()) {
    const event = decodeDeskEvent(await recordAt(source, seq));
    if (event.type !== "refused") continue;
    rows.push({
      source: source.id,
      seq,
      ts: event.t,
      principal: event.principal,
      tool: event.tool,
      problems: event.problems.map((item) => `${item.check}: ${item.detail}`),
      request: event.request,
    });
  }
  return rows;
}

export async function orders(
  sources: Sources,
  source: Source,
  name: string,
  cursor: string | undefined,
  onlyRefused: boolean,
): Promise<Page<OrderRow>> {
  const book = bookOf(source, name);
  if (!book) return { rows: [] };
  const list = onlyRefused ? book.refused : book.decisions;
  const { picks, older } = newestFirst([{ source: source.id, list }], cursor);
  const rows: OrderRow[] = [];
  for (const { source: id, index } of picks) {
    const record = await recordAt(sources.get(id), list.seq(index));
    rows.push(orderRow(source, record, decisionOf(record)));
  }
  return older === undefined ? { rows } : { rows, older };
}

function decisionOf(record: JournalRecord): Decision {
  const event = decodeEvent(record);
  if (event.type === "decision") return event;
  throw new GauntletError(
    "not-found",
    `record ${record.seq} is not a decision on an order`,
  );
}

function orderRow(
  source: Source,
  record: JournalRecord,
  { id, order, approved, dryRun, findings }: Decision,
): OrderRow {
  return {
    source: source.id,
    seq: record.seq,
    ts: record.ts,
    id,
    clientId: order.clientId,
    symbol: order.symbol,
    side: order.side,
    size: formatFixed(order.size),
    price: formatFixed(order.price),
    tif: order.tif,
    reduceOnly: order.reduceOnly,
    approved,
    dryRun,
    failed: findings.filter((item) => !item.ok).map((item) => item.check),
  };
}

// One order from what gave it to what became of it, each link with the record
// that says so.
export async function orderView(
  source: Source,
  name: string,
  seq: number,
): Promise<OrderView> {
  bookOf(source, name);
  const record = await recordAt(source, seq);
  if (record.stream !== riskStream(name)) {
    throw new GauntletError("not-found", `record ${seq} is of another stream`);
  }
  const decision = decisionOf(record);
  const { order, inputs, findings, limitsDigest } = decision;
  const row = orderRow(source, record, decision);
  const wrong = row.failed.join(", ");
  const links: ChainLink[] = [
    ...(await deskLinks(source, name, order.clientId, order.symbol)),
    {
      seq,
      ts: record.ts,
      what: "risk",
      line: `${decision.approved ? "approved" : `refused: ${wrong}`}, ${findings.length} checks`,
    },
  ];
  let searched = 0;
  let over = !decision.approved || decision.dryRun;
  if (!over) {
    for await (const next of source.journal.read({
      stream: record.stream,
      from: seq + 1,
      limit: MAX_CHAIN_SEARCH,
    })) {
      searched += 1;
      const event = decodeEvent(next);
      if (!("clientId" in event) || event.clientId !== order.clientId) continue;
      const line = riskLine(event);
      if (line) links.push({ seq: next.seq, ts: next.ts, ...line });
      if (event.type === "order-ended") {
        over = true;
        break;
      }
    }
  }
  return {
    order: row,
    limitsDigest,
    findings,
    inputs: JSON.stringify(toText(inputs), null, 2),
    chain: links.sort((a, b) => a.seq - b.seq),
    ...(!over && searched === MAX_CHAIN_SEARCH ? { chainCut: searched } : {}),
  };
}

function riskLine(
  event: RiskEvent,
): { readonly what: string; readonly line: string } | undefined {
  switch (event.type) {
    case "fill":
      return {
        what: "fill",
        line: `${formatFixed(event.size)} at ${formatFixed(event.price)} as ${event.liquidity}, fee ${formatFixed(event.fee)}, result ${formatFixed(event.realizedPnl)}${event.liquidation ? ", a liquidation" : ""}`,
      };
    case "order-unanswered":
      return { what: "no answer", line: event.error };
    case "order-ended":
      return {
        what: "end",
        line: `${event.ending}, ${formatFixed(event.filled)} filled`,
      };
    default:
      return undefined;
  }
}

async function deskLinks(
  source: Source,
  name: string,
  clientId: string,
  symbol: string,
): Promise<readonly ChainLink[]> {
  const place = source.projection.desks.get(name)?.orders.get(clientId);
  if (!place) return [];
  const links: ChainLink[] = [];
  const add = (record: JournalRecord): void => {
    let link: ChainLink | undefined;
    try {
      link = deskLink(record, clientId, symbol);
    } catch (error) {
      link = {
        seq: record.seq,
        ts: record.ts,
        what: "unreadable",
        line: messageOf(error),
      };
    }
    if (link) links.push(link);
  };
  if (place.bar !== undefined) add(await recordAt(source, place.bar));
  for await (const record of source.journal.read({
    stream: deskStream(name),
    from: place.seq,
    limit: MAX_CHAIN_SEARCH,
  })) {
    // The decision about the next bar is not about this order.
    if (record.type === "bar") break;
    add(record);
  }
  return links;
}
