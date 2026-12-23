import { type Decoder, decoders } from "../base/decode.ts";
import { type Fixed, formatFixed, ZERO } from "../base/fixed.ts";
import { isRecord, type JsonObject } from "../base/json.ts";
import type { OrderRequest } from "../venue/types.ts";

const MAX_ID = 128;
// Ids the exchange gives its own orders, and ids of orders this layer sends
// to flatten. A caller that could use the second would have a way around the
// kill switch.
export const FLATTEN_PREFIX = "flatten:";
const RESERVED_PREFIXES = ["exchange:", FLATTEN_PREFIX];
// 10^14 whole units. A product of two such numbers is still small to compute.
const MAX_UNITS = 10n ** 22n;
const NAME = /^[\x21-\x7e]+$/;

const FIELDS: ReadonlySet<string> = new Set([
  "clientId",
  "symbol",
  "side",
  "size",
  "price",
  "tif",
  "reduceOnly",
  "trigger",
]);
const TRIGGER_FIELDS: ReadonlySet<string> = new Set(["price", "kind"]);

export type OrderCopy = {
  // What could not be read holds an empty value, and problem says so. An
  // order with a problem never gets further than its decision.
  readonly order: OrderRequest;
  readonly problem?: string;
};

// Everything after this works on the copy. The caller keeps its object, may
// change it while the decision is on its way to the disk, and may have given
// it getters that answer differently each time. So each field is read once.
export function copyOrder(input: unknown): OrderCopy {
  const problems: string[] = [];
  let fields: Record<string, unknown> = {};
  let trigger: Record<string, unknown> | undefined;
  try {
    if (!isRecord(input)) {
      problems.push("an order is an object");
    } else {
      fields = readOnce(input, FIELDS, problems, "");
      if (fields.trigger !== undefined) {
        if (isRecord(fields.trigger)) {
          trigger = readOnce(
            fields.trigger,
            TRIGGER_FIELDS,
            problems,
            "trigger.",
          );
        } else {
          problems.push("trigger is not an object");
        }
      }
    }
  } catch {
    problems.push("the order cannot be read");
  }
  const { side, tif, reduceOnly } = fields;
  const clientId = name(fields.clientId, "clientId", problems);
  if (RESERVED_PREFIXES.some((prefix) => clientId.startsWith(prefix))) {
    problems.push("clientId starts with a reserved prefix");
  }
  if (side !== "buy" && side !== "sell") problems.push("side is buy or sell");
  if (tif !== "gtc" && tif !== "ioc" && tif !== "post-only") {
    problems.push("tif is gtc, ioc, or post-only");
  }
  if (typeof reduceOnly !== "boolean") {
    problems.push("reduceOnly is true or false");
  }
  // The caller gets this object back in the decision, and it is what the venue
  // was sent and what the reservation holds.
  const order: OrderRequest = Object.freeze({
    clientId,
    symbol: name(fields.symbol, "symbol", problems),
    side: side === "sell" ? "sell" : "buy",
    size: amount(fields.size, "size", problems),
    price: amount(fields.price, "price", problems),
    tif: tif === "gtc" || tif === "post-only" ? tif : "ioc",
    reduceOnly: reduceOnly === true,
    ...(trigger === undefined
      ? {}
      : {
          trigger: Object.freeze({
            price: amount(trigger.price, "trigger.price", problems),
            kind: kind(trigger.kind, problems),
          }),
        }),
  });
  return problems.length === 0
    ? { order }
    : { order, problem: problems.join("; ") };
}

function readOnce(
  input: Record<string, unknown>,
  known: ReadonlySet<string>,
  problems: string[],
  at: string,
): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  // A misspelled reduceOnly that is passed over is an order that opens.
  if (Object.keys(input).some((key) => !known.has(key))) {
    problems.push(`${at === "" ? "the order" : "trigger"} has unknown fields`);
  }
  for (const key of known) fields[key] = input[key];
  return fields;
}

function name(value: unknown, what: string, problems: string[]): string {
  if (typeof value !== "string" || value.length > MAX_ID || !NAME.test(value)) {
    problems.push(`${what} is 1 to ${MAX_ID} printable ASCII characters`);
    return "";
  }
  return value;
}

function amount(value: unknown, what: string, problems: string[]): Fixed {
  if (typeof value !== "bigint") {
    problems.push(`${what} is not a Fixed`);
    return ZERO;
  }
  if (value <= 0n || value > MAX_UNITS) {
    problems.push(`${what} is out of range`);
    return ZERO;
  }
  return value as Fixed;
}

function kind(value: unknown, problems: string[]): "stop" | "take-profit" {
  if (value === "stop" || value === "take-profit") return value;
  problems.push("trigger.kind is stop or take-profit");
  return "stop";
}

export function sameOrder(a: OrderRequest, b: OrderRequest): boolean {
  return (
    a.clientId === b.clientId &&
    a.symbol === b.symbol &&
    a.side === b.side &&
    a.size === b.size &&
    a.price === b.price &&
    a.tif === b.tif &&
    a.reduceOnly === b.reduceOnly &&
    a.trigger?.price === b.trigger?.price &&
    a.trigger?.kind === b.trigger?.kind
  );
}

export function encodeOrder(order: OrderRequest): JsonObject {
  return {
    clientId: order.clientId,
    symbol: order.symbol,
    side: order.side,
    size: formatFixed(order.size),
    price: formatFixed(order.price),
    tif: order.tif,
    reduceOnly: order.reduceOnly,
    ...(order.trigger === undefined
      ? {}
      : {
          trigger: {
            price: formatFixed(order.trigger.price),
            kind: order.trigger.kind,
          },
        }),
  };
}

export const sideDecoder = decoders.enumeration(["buy", "sell"]);

export const orderDecoder: Decoder<OrderRequest> = decoders.object({
  clientId: decoders.string(),
  symbol: decoders.string(),
  side: sideDecoder,
  size: decoders.fixed,
  price: decoders.fixed,
  tif: decoders.enumeration(["gtc", "ioc", "post-only"]),
  reduceOnly: decoders.boolean,
  trigger: decoders.optional(
    decoders.object({
      price: decoders.fixed,
      kind: decoders.enumeration(["stop", "take-profit"]),
    }),
  ),
});
