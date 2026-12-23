import { type Decoder, decode, decoders } from "../base/decode.ts";
import { GauntletError, messageOf } from "../base/errors.ts";
import { type Fixed, formatFixed } from "../base/fixed.ts";
import { isRecord, type Json, setOwn } from "../base/json.ts";
import {
  type AppendInput,
  type JournalRecord,
  STREAMS,
} from "../journal/index.ts";
import type { OrderRequest } from "../venue/index.ts";
import {
  type Book,
  type Expectation,
  type Mode,
  type PolicyAnswer,
  type Problem,
  type Quote,
  type Source,
  STAGES,
  type Stage,
} from "./types.ts";

export type StageCause =
  // Somebody asked for it.
  | "person"
  // The start of a replay, which has no evidence behind it.
  | "replay"
  // The mean of realized less expected left what is allowed.
  | "execution"
  // The mean return is below what the evidence said.
  | "result"
  | "kill-switch"
  // The configuration names something else than the stage was given to.
  | "configuration";

export type Interval = {
  readonly value: number;
  readonly low: number;
  readonly high: number;
  readonly n: number;
};

export type DeskEvent =
  | {
      readonly type: "opened";
      readonly t: number;
      readonly mode: Mode;
      readonly venue: string;
      readonly by: string;
      readonly config: string;
      readonly subject: string;
    }
  | {
      readonly type: "stage";
      readonly t: number;
      readonly from: Stage;
      readonly to: Stage;
      readonly cause: StageCause;
      readonly by: string;
      readonly reason: string;
      readonly subject: string;
      readonly evidence?: { readonly id: string; readonly digest: string };
      // Kept while the stage is above research.
      readonly expectation?: Expectation;
      readonly statistic?: Interval;
      // When the switch was engaged that this answers to.
      readonly killedAt?: number;
    }
  | {
      readonly type: "promotion-refused";
      readonly t: number;
      readonly to: Stage;
      readonly by: string;
      readonly problems: readonly Problem[];
    }
  | {
      // What was decided when a bar closed, and what it was decided on.
      readonly type: "bar";
      readonly t: number;
      // Close time.
      readonly bar: number;
      readonly index: number;
      readonly action: "paper" | "shadow" | "skipped";
      readonly reason?: string;
      // Bars that closed since the one before and that nobody acted on.
      readonly missed: number;
      readonly closes: Readonly<Record<string, number>>;
      readonly funding: Readonly<Record<string, number>>;
      // Fractions of equity, as the strategy gave them.
      readonly targets: Readonly<Record<string, number>>;
      readonly quotes: Readonly<Record<string, Quote>>;
      readonly book: Book;
      // Signed sizes to get to.
      readonly goals: Readonly<Record<string, Fixed>>;
      // Why the others are left as they are.
      readonly left: Readonly<Record<string, string>>;
    }
  | {
      // How the time since a decision went.
      readonly type: "outcome";
      readonly t: number;
      readonly bar: number;
      // Fractions of the equity at the decision.
      readonly realized: number;
      readonly expected: number;
      // The part of the expected return that is cost, funding included.
      readonly expectedCost: number;
      // Whether it covers one bar and no more. Only those are watched.
      readonly counted: boolean;
      // Funding that a book in shadow owes for it.
      readonly funding: Fixed;
    }
  | {
      readonly type: "dropped";
      readonly t: number;
      readonly bar: number;
      readonly symbols: readonly string[];
      readonly reason: string;
    }
  | {
      // Written before the order goes anywhere.
      readonly type: "order";
      readonly t: number;
      readonly source: Source;
      readonly order: OrderRequest;
      readonly policy?: PolicyAnswer;
      readonly charges?: readonly Charge[];
    }
  | {
      // The policy was asked again about an order that is written down and not
      // sent, and let it through by another rule or for a further charge.
      readonly type: "admitted";
      readonly t: number;
      readonly clientId: string;
      readonly policy: PolicyAnswer;
      readonly charges: readonly Charge[];
    }
  | {
      // The session has text that somebody else could have written. Once for
      // each session, and before it gets the text.
      readonly type: "tainted";
      readonly t: number;
      readonly principal: string;
      readonly session: string;
      readonly by: "read_market" | "run";
    }
  | {
      readonly type: "answer";
      readonly t: number;
      readonly clientId: string;
      // Of the risk gate.
      readonly decision?: string;
      readonly approved: boolean;
      readonly problems: readonly Problem[];
      // Of the venue. Absent when it did not answer. An order without an answer
      // gets a second one of these when the gate finds out how it ended.
      readonly status?: string;
      // What a book in shadow assumes was filled.
      readonly shadow?: {
        readonly size: Fixed;
        readonly notional: Fixed;
        readonly fee: Fixed;
      };
      readonly note?: string;
    }
  | {
      // A request of an agent that did not become an order.
      readonly type: "refused";
      readonly t: number;
      readonly principal: string;
      readonly tool: string;
      readonly clientId?: string;
      // The order with this id is written down, and the gate never got it. A
      // request can name the id of any order, so the id alone says nothing.
      readonly unsent?: true;
      readonly problems: readonly Problem[];
      // What was asked for, cut to a length.
      readonly request: string;
      readonly policy?: PolicyAnswer;
      readonly decision?: string;
    }
  | {
      readonly type: "cancel";
      readonly t: number;
      readonly principal: string;
      readonly clientId: string;
    }
  | {
      readonly type: "kill";
      readonly t: number;
      readonly by: string;
      readonly reason: string;
    }
  | {
      // The feed of the live market.
      readonly type: "feed";
      readonly t: number;
      readonly event: string;
      readonly detail: string;
    }
  | {
      readonly type: "closed";
      readonly t: number;
      readonly book: Book;
    };

// What an order takes from the budgets of the policy.
export type Charge = {
  readonly kind: "limit" | "budget";
  readonly key: string;
  readonly amount: number;
};

export type DeskEventType = DeskEvent["type"];

const { array, boolean, enumeration, fixed, integer, number, object } =
  decoders;
const { optional, record, string, union, literal } = decoders;

const problem: Decoder<Problem> = object({
  check: string(),
  detail: string(),
  observed: optional(string()),
  limit: optional(string()),
});
const stage = enumeration(STAGES);
const policy: Decoder<PolicyAnswer> = object({
  effect: enumeration(["allow", "deny", "ask"]),
  rule: optional(string()),
  reason: string(),
  digest: string(),
});
const book: Decoder<Book> = object({
  t: number(),
  cash: fixed,
  holdings: array(object({ symbol: string(), size: fixed, mark: fixed })),
});
export const expectationDecoder: Decoder<Expectation> = object({
  costs: object({
    takerFee: number(),
    makerFee: number(),
    halfSpread: number(),
    impact: number(),
    funding: boolean,
  }),
  returnPerBar: number(),
});
const charge: Decoder<Charge> = object({
  kind: enumeration(["limit", "budget"]),
  key: string(),
  amount: number(),
});
const order: Decoder<OrderRequest> = object({
  clientId: string(),
  symbol: string(),
  side: enumeration(["buy", "sell"]),
  size: fixed,
  price: fixed,
  tif: enumeration(["gtc", "ioc", "post-only"]),
  reduceOnly: boolean,
});

type Bodies = {
  readonly [T in DeskEventType]: Decoder<
    Omit<Extract<DeskEvent, { readonly type: T }>, "type">
  >;
};

const BODIES: Bodies = {
  opened: object({
    t: number(),
    mode: enumeration(["live", "replay"]),
    venue: string(),
    by: string(),
    config: string(),
    subject: string(),
  }),
  stage: object({
    t: number(),
    from: stage,
    to: stage,
    cause: enumeration([
      "person",
      "replay",
      "execution",
      "result",
      "kill-switch",
      "configuration",
    ]),
    by: string(),
    reason: string(),
    subject: string(),
    evidence: optional(object({ id: string(), digest: string() })),
    expectation: optional(expectationDecoder),
    statistic: optional(
      object({ value: number(), low: number(), high: number(), n: integer() }),
    ),
    killedAt: optional(number()),
  }),
  "promotion-refused": object({
    t: number(),
    to: stage,
    by: string(),
    problems: array(problem),
  }),
  bar: object({
    t: number(),
    bar: number(),
    index: integer(),
    action: enumeration(["paper", "shadow", "skipped"]),
    reason: optional(string()),
    missed: integer(),
    closes: record(number()),
    funding: record(number()),
    targets: record(number()),
    quotes: record(
      object({
        t: number(),
        mark: fixed,
        bid: optional(fixed),
        ask: optional(fixed),
      }),
    ),
    book,
    goals: record(fixed),
    left: record(string()),
  }),
  outcome: object({
    t: number(),
    bar: number(),
    realized: number(),
    expected: number(),
    expectedCost: number(),
    counted: boolean,
    funding: fixed,
  }),
  dropped: object({
    t: number(),
    bar: number(),
    symbols: array(string()),
    reason: string(),
  }),
  order: object({
    t: number(),
    source: union(
      object({ kind: literal("strategy"), bar: number() }),
      object({ kind: literal("agent"), principal: string() }),
    ),
    order,
    policy: optional(policy),
    charges: optional(array(charge)),
  }),
  admitted: object({
    t: number(),
    clientId: string(),
    policy,
    charges: array(charge),
  }),
  tainted: object({
    t: number(),
    principal: string(),
    session: string(),
    by: enumeration(["read_market", "run"]),
  }),
  answer: object({
    t: number(),
    clientId: string(),
    decision: optional(string()),
    approved: boolean,
    problems: array(problem),
    status: optional(string()),
    shadow: optional(object({ size: fixed, notional: fixed, fee: fixed })),
    note: optional(string()),
  }),
  refused: object({
    t: number(),
    principal: string(),
    tool: string(),
    clientId: optional(string()),
    unsent: optional(literal(true)),
    problems: array(problem),
    request: string(),
    policy: optional(policy),
    decision: optional(string()),
  }),
  cancel: object({ t: number(), principal: string(), clientId: string() }),
  kill: object({ t: number(), by: string(), reason: string() }),
  feed: object({ t: number(), event: string(), detail: string() }),
  closed: object({ t: number(), book }),
};

export function deskStream(name: string): string {
  return `${STREAMS.desk}${name}`;
}

// Amounts as decimal strings, and nothing for what is absent.
export function toJson(value: unknown): Json {
  if (typeof value === "bigint") return formatFixed(value as Fixed);
  if (value instanceof Map) return toJson(Object.fromEntries(value));
  if (Array.isArray(value)) return value.map(toJson);
  if (!isRecord(value)) return value as Json;
  const result: Record<string, Json> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) setOwn(result, key, toJson(item));
  }
  return result;
}

export function encodeDeskEvent(
  stream: string,
  event: DeskEvent,
  key?: string,
): AppendInput {
  const { type, ...body } = event;
  const data = toJson(body);
  return key === undefined
    ? { stream, type, data }
    : { stream, type, data, key };
}

export function decodeDeskEvent(
  record: Pick<JournalRecord, "seq" | "type" | "data">,
): DeskEvent {
  const { type, data, seq } = record;
  try {
    if (!Object.hasOwn(BODIES, type)) {
      throw new GauntletError("corrupt", `unknown type ${type}`);
    }
    const body = decode(BODIES[type as DeskEventType] as Decoder<object>, data);
    return { type, ...body } as DeskEvent;
  } catch (cause) {
    throw new GauntletError(
      "corrupt",
      `record ${seq} is not an event of the desk: ${messageOf(cause)}`,
      { cause },
    );
  }
}
