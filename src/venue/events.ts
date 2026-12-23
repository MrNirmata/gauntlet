import { createHash } from "node:crypto";
import { GauntletError } from "../base/errors.ts";
import { type Fixed, fixed, formatFixed } from "../base/fixed.ts";
import { canonicalJson, isRecord, parseJson } from "../base/json.ts";
import type { Side } from "../market/types.ts";
import type { AccountKind, FundingPayment } from "./ledger.ts";
import type { OrderState, VenueEvent } from "./types.ts";

export type TradeKind =
  | "book"
  // The vault takes the position at the mark price.
  | "backstop"
  // Closed against a trader on the other side, at the mark price before the
  // last one.
  | "adl";

export type TradeSide = {
  readonly account: string;
  readonly orderId: string;
  readonly clientId: string;
  readonly liquidity: "maker" | "taker";
  readonly fee: Fixed;
  readonly realized: Fixed;
  readonly liquidation: boolean;
};

export type LiquidationStage = "book" | "backstop" | "adl";

// Everything that changes the state of the exchange. Applying them in order
// to an empty one gives the same state, which is what replica.ts does.
export type ExchangeEventBody =
  | {
      readonly type: "open-account";
      readonly account: string;
      readonly kind: AccountKind;
    }
  // Negative for a withdrawal.
  | {
      readonly type: "deposit";
      readonly account: string;
      readonly amount: Fixed;
    }
  | {
      readonly type: "leverage";
      readonly account: string;
      readonly symbol: string;
      readonly leverage: number;
      readonly isolated: boolean;
    }
  | {
      readonly type: "margin";
      readonly account: string;
      readonly symbol: string;
      readonly amount: Fixed;
    }
  | {
      readonly type: "order";
      readonly account: string;
      // Place in time priority. A lower one at the same price trades first.
      readonly queue: number;
      readonly remaining: Fixed;
      readonly order: OrderState;
    }
  | {
      readonly type: "trade";
      readonly id: string;
      readonly symbol: string;
      readonly kind: TradeKind;
      readonly taker: Side;
      readonly price: Fixed;
      readonly size: Fixed;
      readonly buyer: TradeSide;
      readonly seller: TradeSide;
    }
  | {
      readonly type: "mark";
      readonly symbol: string;
      readonly mark: Fixed;
      readonly oracle: Fixed;
    }
  | {
      readonly type: "funding";
      readonly symbol: string;
      readonly rate: number;
      readonly premium: number;
      readonly oracle: Fixed;
      readonly payments: readonly FundingPayment[];
    }
  | {
      readonly type: "liquidation";
      readonly account: string;
      readonly symbol: string;
      readonly stage: LiquidationStage;
      readonly size: Fixed;
      readonly price: Fixed;
    }
  // Collateral that follows a position to the vault, or the vault paying
  // what a bankrupt account could not.
  | {
      readonly type: "sweep";
      readonly from: string;
      readonly to: string;
      readonly amount: Fixed;
      readonly reason: "backstop" | "bad-debt";
    }
  | {
      readonly type: "schedule-cancel";
      readonly account: string;
      readonly at?: number;
    }
  | {
      readonly type: "halt";
      readonly symbol: string;
      readonly reason: string;
    }
  | { readonly type: "resume"; readonly symbol: string };

export type ExchangeEvent = ExchangeEventBody & {
  readonly seq: number;
  readonly t: number;
};

// Fields that hold a Fixed, wherever they appear. They are written as decimal
// strings and read back by name.
const FIXED_FIELDS: ReadonlySet<string> = new Set([
  "amount",
  "averagePrice",
  "fee",
  "filled",
  "mark",
  "oracle",
  "price",
  "realized",
  "remaining",
  "size",
]);

// One line of canonical JSON, so two equal runs write equal bytes.
export function encodeEvent(event: ExchangeEvent): string {
  return canonicalJson(toText(event));
}

function toText(value: unknown): unknown {
  if (typeof value === "bigint") return formatFixed(value as Fixed);
  if (Array.isArray(value)) return value.map(toText);
  if (!isRecord(value)) return value;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value)) result[key] = toText(value[key]);
  return result;
}

export function decodeEvent(line: string): ExchangeEvent {
  const event = fromText(parseJson(line));
  if (
    !isRecord(event) ||
    typeof event.type !== "string" ||
    typeof event.seq !== "number" ||
    typeof event.t !== "number"
  ) {
    throw new GauntletError("corrupt", "the line is not an exchange event");
  }
  return event as ExchangeEvent;
}

function fromText(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(fromText);
  if (!isRecord(value)) return value;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    const item = value[key];
    result[key] =
      FIXED_FIELDS.has(key) && typeof item === "string"
        ? fixed(item)
        : fromText(item);
  }
  return result;
}

// Keeps the lines, up to a bound, and a digest of all of them. Past the bound
// it goes on counting and hashing and says that lines are missing: a log with
// a hole must not be replayed as if it were whole.
export class EventLog {
  readonly #lines: string[] = [];
  readonly #limit: number;
  readonly #hash = createHash("sha256");
  #count = 0;

  constructor(limit: number) {
    this.#limit = limit;
  }

  readonly append = (event: ExchangeEvent): void => {
    const line = encodeEvent(event);
    this.#hash.update(line).update("\n");
    this.#count += 1;
    if (this.#lines.length < this.#limit) this.#lines.push(line);
  };

  get count(): number {
    return this.#count;
  }

  get complete(): boolean {
    return this.#count === this.#lines.length;
  }

  get lines(): readonly string[] {
    return this.#lines;
  }

  digest(): string {
    return this.#hash.copy().digest("hex");
  }
}

// What one account is told.
export function viewFor(
  account: string,
  event: ExchangeEvent,
): readonly VenueEvent[] {
  const { t } = event;
  switch (event.type) {
    case "order":
      return event.account === account
        ? [{ type: "order", t, order: event.order }]
        : [];
    case "trade": {
      const result: VenueEvent[] = [];
      for (const side of ["buy", "sell"] as const) {
        const own = side === "buy" ? event.buyer : event.seller;
        if (own.account !== account) continue;
        result.push({
          type: "fill",
          t,
          fill: {
            fillId: event.id,
            orderId: own.orderId,
            clientId: own.clientId,
            symbol: event.symbol,
            side,
            price: event.price,
            size: event.size,
            fee: own.fee,
            liquidity: own.liquidity,
            realizedPnl: own.realized,
            liquidation: own.liquidation,
            t,
          },
        });
      }
      return result;
    }
    case "funding": {
      const own = event.payments.find((item) => item.account === account);
      return own
        ? [
            {
              type: "funding",
              t,
              symbol: event.symbol,
              amount: own.amount,
              rate: event.rate,
            },
          ]
        : [];
    }
    case "liquidation":
      return event.account === account
        ? [
            {
              type: "liquidation",
              t,
              symbol: event.symbol,
              size: event.size,
              price: event.price,
            },
          ]
        : [];
    case "halt":
      return [{ type: "halt", t, reason: `${event.symbol}: ${event.reason}` }];
    default:
      return [];
  }
}
