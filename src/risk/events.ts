import { type Decoder, decode, decoders } from "../base/decode.ts";
import { GauntletError, messageOf } from "../base/errors.ts";
import { type Fixed, formatFixed } from "../base/fixed.ts";
import { isRecord, type Json, type JsonObject, setOwn } from "../base/json.ts";
import type { AppendInput, JournalRecord } from "../journal/types.ts";
import type { Fill, OrderRequest } from "../venue/types.ts";
import { configDecoder, encodeConfig } from "./config.ts";
import type { EquityCurve } from "./equity.ts";
import { type Inputs, inputsDecoder } from "./inputs.ts";
import type { LimitEvent } from "./limit-changes.ts";
import { encodeOrder, orderDecoder, sideDecoder } from "./order.ts";
import type { Ending } from "./order-table.ts";
import type { Difference } from "./reconcile.ts";
import {
  encodePanel,
  type ReturnPanel,
  returnPanelDecoder,
} from "./returns.ts";
import type { RiskCheckId, RiskFinding } from "./types.ts";

export type KillCause =
  | "person"
  | "drawdown"
  | "daily-loss"
  | "reconciliation"
  | "stale-data"
  | "venue-errors"
  | "liquidation"
  | "journal";

export type Holding = {
  readonly symbol: string;
  readonly size: Fixed;
  readonly mark: Fixed;
};

// Everything that changes what this layer knows. The state is the sum of
// these, in the live gate as after a restart, because both go through
// RiskState.apply.
export type RiskEvent =
  | LimitEvent
  | {
      // The books start over from the venue's account.
      readonly type: "baseline";
      readonly t: number;
      readonly by: string;
      readonly reason: string;
      readonly cash: Fixed;
      readonly positions: Readonly<Record<string, Fixed>>;
      readonly curve: EquityCurve;
    }
  | {
      readonly type: "history";
      readonly digest: string;
      readonly panel: ReturnPanel;
    }
  | {
      readonly type: "decision";
      readonly id: string;
      readonly approved: boolean;
      // Asked by check() and not by submit(). It reserves nothing.
      readonly dryRun: boolean;
      readonly limitsDigest: string;
      readonly order: OrderRequest;
      readonly inputs: Inputs;
      readonly findings: readonly RiskFinding[];
    }
  | {
      readonly type: "order-unanswered";
      readonly clientId: string;
      readonly error: string;
    }
  | {
      readonly type: "order-ended";
      readonly clientId: string;
      readonly ending: Ending;
      readonly filled: Fixed;
    }
  | ({ readonly type: "fill" } & Fill)
  | {
      readonly type: "funding";
      readonly t: number;
      readonly symbol: string;
      // Positive when the account pays.
      readonly amount: Fixed;
    }
  | {
      readonly type: "transfer";
      readonly t: number;
      readonly by: string;
      // Negative for a withdrawal.
      readonly amount: Fixed;
      readonly before: Fixed;
    }
  | {
      readonly type: "equity";
      readonly curve: EquityCurve;
      readonly maintenance: Fixed;
      readonly holdings: readonly Holding[];
    }
  | {
      readonly type: "peak-reset";
      readonly t: number;
      readonly by: string;
      readonly approvedBy: string;
      readonly equity: Fixed;
    }
  | {
      readonly type: "kill";
      readonly t: number;
      readonly cause: KillCause;
      readonly reason: string;
      readonly by: string;
      // Whether the positions are to be closed as well.
      readonly flatten: boolean;
    }
  | { readonly type: "flatten"; readonly t: number; readonly by: string }
  | { readonly type: "release"; readonly t: number; readonly by: string }
  | {
      // What the kill switch has come to, whenever that changes.
      readonly type: "wind-down";
      readonly done: boolean;
      readonly openOrders: readonly string[];
      readonly holdings: Readonly<Record<string, Fixed>>;
      readonly problem?: string;
    }
  | {
      // Empty when the books agree again.
      readonly type: "reconciliation";
      readonly differences: readonly Difference[];
    }
  | {
      // Limits the account is over without an order. Empty when it is not.
      readonly type: "breach";
      readonly findings: readonly RiskFinding[];
    };

export type RiskEventType = RiskEvent["type"];

export function toText(value: unknown): Json {
  if (typeof value === "bigint") return formatFixed(value as Fixed);
  if (Array.isArray(value)) return value.map(toText);
  if (!isRecord(value)) return value as Json;
  const result: Record<string, Json> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) setOwn(result, key, toText(item));
  }
  return result;
}

function encodeBody(event: RiskEvent): JsonObject {
  const { type: _, ...body } = event;
  const data = toText(body) as JsonObject;
  switch (event.type) {
    case "limits-active":
    case "limits-proposed":
      return { ...data, config: encodeConfig(event.config) };
    case "history":
      return { ...data, panel: encodePanel(event.panel) };
    case "decision":
      return { ...data, order: encodeOrder(event.order) };
    default:
      return data;
  }
}

export function encodeEvent(stream: string, event: RiskEvent): AppendInput {
  return { stream, type: event.type, data: encodeBody(event) };
}

const {
  array,
  boolean,
  enumeration,
  fixed,
  integer,
  number,
  object,
  optional,
  record,
  string,
} = decoders;

const CHECKS: Readonly<Record<RiskCheckId, true>> = {
  "kill-switch": true,
  "stale-market": true,
  "stale-account": true,
  "unknown-symbol": true,
  "malformed-order": true,
  "duplicate-order": true,
  "price-collar": true,
  "order-notional": true,
  "order-participation": true,
  "order-rate": true,
  "position-notional": true,
  "gross-exposure": true,
  "net-exposure": true,
  leverage: true,
  concentration: true,
  "daily-loss": true,
  drawdown: true,
  "portfolio-var": true,
  "liquidation-distance": true,
  "open-orders": true,
  reconciliation: true,
};

const findings: Decoder<readonly RiskFinding[]> = array(
  object({
    check: enumeration(Object.keys(CHECKS) as RiskCheckId[]),
    ok: boolean,
    detail: string(),
    observed: optional(string()),
    limit: optional(string()),
  }),
);

const curve: Decoder<EquityCurve> = object({
  t: number(),
  equity: fixed,
  peak: fixed,
  day: integer(),
  dayStart: fixed,
});

type Bodies = {
  readonly [T in RiskEventType]: Decoder<
    Omit<Extract<RiskEvent, { readonly type: T }>, "type">
  >;
};

const BODIES: Bodies = {
  "limits-active": object({
    config: configDecoder,
    digest: string(),
    by: string(),
    reason: string(),
  }),
  "limits-proposed": object({
    config: configDecoder,
    digest: string(),
    by: string(),
    due: number(),
    looser: array(string()),
  }),
  baseline: object({
    t: number(),
    by: string(),
    reason: string(),
    cash: fixed,
    positions: record(fixed),
    curve,
  }),
  history: object({ digest: string(), panel: returnPanelDecoder }),
  decision: object({
    id: string(),
    approved: boolean,
    dryRun: boolean,
    limitsDigest: string(),
    order: orderDecoder,
    inputs: inputsDecoder,
    findings,
  }),
  "order-unanswered": object({ clientId: string(), error: string() }),
  "order-ended": object({
    clientId: string(),
    ending: enumeration([
      "filled",
      "cancelled",
      "rejected",
      "absent",
      "withheld",
    ]),
    filled: fixed,
  }),
  fill: object({
    fillId: string(),
    orderId: string(),
    clientId: string(),
    symbol: string(),
    side: sideDecoder,
    price: fixed,
    size: fixed,
    fee: fixed,
    liquidity: enumeration(["maker", "taker"]),
    realizedPnl: fixed,
    liquidation: boolean,
    t: number(),
  }),
  funding: object({ t: number(), symbol: string(), amount: fixed }),
  transfer: object({ t: number(), by: string(), amount: fixed, before: fixed }),
  equity: object({
    curve,
    maintenance: fixed,
    holdings: array(object({ symbol: string(), size: fixed, mark: fixed })),
  }),
  "peak-reset": object({
    t: number(),
    by: string(),
    approvedBy: string(),
    equity: fixed,
  }),
  kill: object({
    t: number(),
    cause: enumeration([
      "person",
      "drawdown",
      "daily-loss",
      "reconciliation",
      "stale-data",
      "venue-errors",
      "liquidation",
      "journal",
    ]),
    reason: string(),
    by: string(),
    flatten: boolean,
  }),
  flatten: object({ t: number(), by: string() }),
  release: object({ t: number(), by: string() }),
  "wind-down": object({
    done: boolean,
    openOrders: array(string()),
    holdings: record(fixed),
    problem: optional(string()),
  }),
  reconciliation: object({
    differences: array(
      object({
        kind: enumeration([
          "missing-fill",
          "unknown-order",
          "position-mismatch",
          "balance-drift",
        ]),
        subject: string(),
        expected: string(),
        actual: string(),
      }),
    ),
  }),
  breach: object({ findings }),
};

// A record that this version cannot read is an error and is not passed over.
// It may be the one that engaged the kill switch.
export function decodeEvent(record: JournalRecord): RiskEvent {
  if (!Object.hasOwn(BODIES, record.type)) {
    throw corrupt(record, `the type ${record.type} is not known`);
  }
  const type = record.type as RiskEventType;
  const body: Decoder<object> = BODIES[type];
  try {
    return { type, ...decode(body, record.data) } as RiskEvent;
  } catch (error) {
    throw corrupt(record, messageOf(error));
  }
}

function corrupt(record: JournalRecord, why: string): GauntletError {
  return new GauntletError(
    "corrupt",
    `record ${record.seq} of ${record.stream} is not a risk event: ${why}`,
    { details: { seq: record.seq } },
  );
}
