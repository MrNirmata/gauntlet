import { type Decoder, decoders } from "../base/decode.ts";
import type { Fixed } from "../base/fixed.ts";

// Everything a decision depends on besides the order, the limits, and the
// history. It is written to the journal with the decision, so what is not in
// here cannot have had a part in it. What could not be read is absent, and a
// check that needs it fails.
export type SymbolInputs = {
  readonly symbol: string;
  // Absent when the venue does not list the symbol.
  readonly instrument?: {
    readonly sizeDecimals: number;
    readonly maxLeverage: number;
    readonly minNotional: Fixed;
  };
  readonly mark?: Fixed;
  readonly book?: {
    readonly t: number;
    readonly bid?: Fixed;
    readonly ask?: Fixed;
    // Size on each side that is no further from the mark than the collar.
    readonly bidDepth: Fixed;
    readonly askDepth: Fixed;
  };
  // Signed sizes: what the venue says, and what the fills add up to.
  readonly position?: Fixed;
  readonly booked: Fixed;
  readonly liquidationPrice?: Fixed;
  // Open orders and those without an answer yet, whole or what is left.
  readonly buySize: Fixed;
  readonly sellSize: Fixed;
  readonly buyValue: Fixed;
  readonly sellValue: Fixed;
  // The part of it that the venue has not confirmed.
  readonly buyInFlight: Fixed;
  readonly sellInFlight: Fixed;
};

export type Inputs = {
  readonly now: number;
  // A flatten order is one this layer sends itself.
  readonly origin: "caller" | "flatten";
  // What is wrong with the request as an object.
  readonly problem?: string;
  readonly killed?: string;
  readonly duplicate?: string;
  // The symbol of the order and every symbol with a position or an order.
  readonly symbols: readonly SymbolInputs[];
  readonly account?: {
    readonly t: number;
    readonly equity: Fixed;
    readonly maintenance: Fixed;
  };
  readonly openOrders: number;
  // What the open orders cost at once if they all fill at their limits.
  readonly openCost: Fixed;
  // Orders approved in the last minute.
  readonly recentOrders: number;
  readonly peak: Fixed;
  readonly dayStart: Fixed;
  // Why the two books do not agree. Empty when they do.
  readonly differences: readonly string[];
  // Digest of the return history.
  readonly history?: string;
};

const { array, enumeration, fixed, integer, number, object, optional, string } =
  decoders;

export const inputsDecoder: Decoder<Inputs> = object({
  now: number(),
  origin: enumeration(["caller", "flatten"]),
  problem: optional(string()),
  killed: optional(string()),
  duplicate: optional(string()),
  symbols: array(
    object({
      symbol: string(),
      instrument: optional(
        object({
          sizeDecimals: integer(),
          maxLeverage: number(),
          minNotional: fixed,
        }),
      ),
      mark: optional(fixed),
      book: optional(
        object({
          t: number(),
          bid: optional(fixed),
          ask: optional(fixed),
          bidDepth: fixed,
          askDepth: fixed,
        }),
      ),
      position: optional(fixed),
      booked: fixed,
      liquidationPrice: optional(fixed),
      buySize: fixed,
      sellSize: fixed,
      buyValue: fixed,
      sellValue: fixed,
      buyInFlight: fixed,
      sellInFlight: fixed,
    }),
  ),
  account: optional(object({ t: number(), equity: fixed, maintenance: fixed })),
  openOrders: integer(),
  openCost: fixed,
  recentOrders: integer(),
  peak: fixed,
  dayStart: fixed,
  differences: array(string()),
  history: optional(string()),
});
