import { GauntletError } from "../base/errors.ts";
import { add, div, type Fixed, mul, ZERO } from "../base/fixed.ts";
import { type Journal, STREAMS } from "../journal/index.ts";
import { decodeEvent } from "../risk/events.ts";
import { type RiskEvent, riskStream } from "../risk/index.ts";
import {
  type Parts,
  type Reference,
  referenceOf,
  splitFill,
} from "./attribution.ts";
import { type DeskEvent, decodeDeskEvent } from "./events.ts";

type Desk<T extends DeskEvent["type"]> = Extract<DeskEvent, { type: T }>;
type Risk<T extends RiskEvent["type"]> = Extract<RiskEvent, { type: T }>;
// With the number of the record it was read from.
type At<T> = T & { readonly seq: number };

export type Explanation = {
  readonly clientId: string;
  readonly stream: string;
  // Absent for a request that never became an order.
  readonly order?: At<Desk<"order">>;
  // Later answers of the policy that let it through, when it was not sent at
  // the first one.
  readonly admitted: readonly At<Desk<"admitted">>[];
  // What the strategy saw and wanted. Absent for an order of an agent.
  readonly bar?: At<Desk<"bar">>;
  // Requests of an agent under this name that were turned down.
  readonly refused: readonly At<Desk<"refused">>[];
  readonly answers: readonly At<Desk<"answer">>[];
  readonly cancels: readonly At<Desk<"cancel">>[];
  // Every time the gate looked at it, with all findings and what they were
  // measured from.
  readonly decisions: readonly At<Risk<"decision">>[];
  readonly unanswered: readonly At<Risk<"order-unanswered">>[];
  readonly ended?: At<Risk<"order-ended">>;
  readonly fills: readonly At<Risk<"fill">>[];
  readonly filled: Fixed;
  readonly averagePrice?: Fixed;
  // What the fills cost against the middle of the book of the decision.
  readonly costs: Omit<Parts, "price" | "funding">;
  readonly reference?: Reference;
};

// Everything the journal has about one order. It takes the client id, or the
// id the venue gave the order, or, for an agent, the id it chose itself when
// only one agent chose it.
export async function explainOrder(
  journal: Journal,
  id: string,
  name?: string,
): Promise<Explanation> {
  const streams =
    name === undefined
      ? journal.streams(STREAMS.desk)
      : [`${STREAMS.desk}${name}`];
  for (const stream of streams) {
    const desk = stream.slice(STREAMS.desk.length);
    const clientId = await nameOf(journal, stream, riskStream(desk), id);
    if (clientId !== undefined) {
      return collect(journal, stream, riskStream(desk), clientId);
    }
  }
  throw new GauntletError("not-found", `the journal has no order ${id}`);
}

async function nameOf(
  journal: Journal,
  stream: string,
  gateStream: string,
  id: string,
): Promise<string | undefined> {
  const short = new Set<string>();
  const types = ["order", "refused"];
  for await (const record of journal.read({ stream, types })) {
    const event = decodeDeskEvent(record);
    const full = fullNameOf(event);
    if (full === undefined) continue;
    if (full === id) return full;
    if (full.startsWith("agent/") && full.endsWith(`/${id}`)) short.add(full);
  }
  if (short.size > 1) {
    throw new GauntletError(
      "conflict",
      `${id} is the name of more than one order: ${[...short].join(", ")}`,
    );
  }
  const [only] = short;
  if (only !== undefined) return only;
  const fills = journal.read({ stream: gateStream, types: ["fill"] });
  for await (const record of fills) {
    const event = decodeEvent(record);
    if (event.type === "fill" && event.orderId === id) return event.clientId;
  }
  return undefined;
}

function fullNameOf(event: DeskEvent): string | undefined {
  if (event.type === "order") return event.order.clientId;
  if (event.type !== "refused" || event.clientId === undefined)
    return undefined;
  return `agent/${event.principal}/${event.clientId}`;
}

async function collect(
  journal: Journal,
  stream: string,
  gateStream: string,
  clientId: string,
): Promise<Explanation> {
  let order: Explanation["order"];
  let bar: Explanation["bar"];
  let last: Explanation["bar"];
  const admitted: At<Desk<"admitted">>[] = [];
  const refused: At<Desk<"refused">>[] = [];
  const answers: At<Desk<"answer">>[] = [];
  const cancels: At<Desk<"cancel">>[] = [];
  for await (const record of journal.read({ stream })) {
    const event = decodeDeskEvent(record);
    const { seq } = record;
    if (event.type === "bar") {
      last = { ...event, seq };
    } else if (event.type === "order" && event.order.clientId === clientId) {
      order = { ...event, seq };
      if (event.source.kind === "strategy") bar = last;
    } else if (event.type === "refused" && fullNameOf(event) === clientId) {
      refused.push({ ...event, seq });
    } else if (event.type === "admitted" && event.clientId === clientId) {
      admitted.push({ ...event, seq });
    } else if (event.type === "answer" && event.clientId === clientId) {
      answers.push({ ...event, seq });
    } else if (event.type === "cancel" && event.clientId === clientId) {
      cancels.push({ ...event, seq });
    }
  }

  const decisions: At<Risk<"decision">>[] = [];
  const unanswered: At<Risk<"order-unanswered">>[] = [];
  const fills: At<Risk<"fill">>[] = [];
  let ended: Explanation["ended"];
  let reference: Reference | undefined;
  let costs = { spread: ZERO, impact: ZERO, fee: ZERO };
  let filled = ZERO;
  let paid = ZERO;
  const types = ["decision", "order-unanswered", "order-ended", "fill"];
  for await (const record of journal.read({ stream: gateStream, types })) {
    const event = decodeEvent(record);
    const { seq } = record;
    if (event.type === "decision" && event.order.clientId === clientId) {
      decisions.push({ ...event, seq });
      if (event.approved && !event.dryRun) reference = referenceOf(event);
    } else if (
      event.type === "order-unanswered" &&
      event.clientId === clientId
    ) {
      unanswered.push({ ...event, seq });
    } else if (event.type === "order-ended" && event.clientId === clientId) {
      ended = { ...event, seq };
    } else if (event.type === "fill" && event.clientId === clientId) {
      fills.push({ ...event, seq });
      const { spread, impact, fee } = splitFill(event, reference);
      costs = {
        spread: add(costs.spread, spread),
        impact: add(costs.impact, impact),
        fee: add(costs.fee, fee),
      };
      filled = add(filled, event.size);
      paid = add(paid, mul(event.size, event.price));
    }
  }
  return {
    clientId,
    stream,
    ...(order === undefined ? {} : { order }),
    ...(bar === undefined ? {} : { bar }),
    admitted,
    refused,
    answers,
    cancels,
    decisions,
    unanswered,
    ...(ended === undefined ? {} : { ended }),
    fills,
    filled,
    ...(filled === 0n ? {} : { averagePrice: div(paid, filled) }),
    costs,
    ...(reference === undefined ? {} : { reference }),
  };
}
