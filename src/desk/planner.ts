import {
  abs,
  type Fixed,
  fromFloat,
  max,
  min,
  mul,
  sub,
  toNumber,
  ZERO,
} from "../base/fixed.ts";
import type { BookLevel, BookSnapshot, Instrument } from "../market/index.ts";
import { isPrice, roundPrice, roundSize } from "../venue/index.ts";
import type { DeskConfig, Quote } from "./types.ts";

export type GoalInput = {
  readonly targets: ReadonlyMap<string, number>;
  readonly equity: Fixed;
  readonly instruments: ReadonlyMap<string, Instrument>;
  readonly held: ReadonlyMap<string, Fixed>;
  readonly quotes: ReadonlyMap<string, Quote>;
  readonly maxGross: number;
  readonly band: number;
};

export type Goals = {
  // Signed sizes to get to, on the grid of the venue.
  readonly goals: ReadonlyMap<string, Fixed>;
  // Every other symbol that has a target or a position, and why nothing is
  // done about it.
  readonly left: ReadonlyMap<string, string>;
};

// What the targets mean in units. The scaling and the band are those of the
// backtest. The rest is what a venue asks for and a backtest does not have:
// lots, and a smallest order.
export function goalsOf(input: GoalInput): Goals {
  const { targets, held, instruments, quotes, equity } = input;
  const goals = new Map<string, Fixed>();
  const left = new Map<string, string>();
  const worth = toNumber(equity);
  let wanted = 0;
  for (const weight of targets.values()) wanted += Math.abs(weight);
  const scale = wanted > input.maxGross ? input.maxGross / wanted : 1;
  const symbols = new Set([...targets.keys(), ...held.keys()]);
  for (const symbol of [...symbols].sort()) {
    const target = targets.get(symbol) ?? 0;
    const has = held.get(symbol) ?? ZERO;
    if (target === 0 && has === 0n) continue;
    const instrument = instruments.get(symbol);
    const mark = quotes.get(symbol)?.mark;
    if (instrument === undefined) {
      left.set(symbol, "the venue does not list it");
      continue;
    }
    if (mark === undefined || mark <= 0n) {
      left.set(symbol, "no price");
      continue;
    }
    if (target === 0) {
      goals.set(symbol, ZERO);
      continue;
    }
    if (!(worth > 0)) {
      left.set(symbol, "the account is worth nothing");
      continue;
    }
    const price = toNumber(mark);
    const size = roundSize(
      instrument,
      fromFloat((Math.abs(target) * scale * worth) / price, "down"),
    );
    const goal = (target < 0 ? -size : size) as Fixed;
    const change = abs(sub(goal, has));
    if (toNumber(change) * price <= input.band * worth) {
      left.set(symbol, "inside the band");
    } else if (goal !== 0n && mul(change, mark) < instrument.minNotional) {
      left.set(symbol, "below the smallest order");
    } else {
      goals.set(symbol, goal);
    }
  }
  return { goals, left };
}

export type SliceInput = {
  readonly goal: Fixed;
  readonly held: Fixed;
  readonly instrument: Instrument;
  readonly mark: Fixed;
  readonly book: BookSnapshot;
  readonly maxOrderNotional: Fixed;
  readonly execution: Pick<
    DeskConfig["execution"],
    "participation" | "slippage"
  >;
};

export type Slice = {
  readonly side: "buy" | "sell";
  readonly size: Fixed;
  readonly price: Fixed;
  readonly reduceOnly: boolean;
};

export type NextSlice =
  | { readonly kind: "send"; readonly slice: Slice }
  // What is left is too small to trade, or there is nothing left.
  | { readonly kind: "done" }
  // The book has no room for it now.
  | { readonly kind: "wait"; readonly reason: string };

// Whether getting from one size to the other starts by giving up some of it.
export function reducesFirst(held: Fixed, goal: Fixed): boolean {
  return held !== 0n && (held > 0n ? goal < held : goal > held);
}

// One order on the way to the goal. A position that changes sign is closed
// first and opened after that, so that the closing part is reduce-only and
// can never open anything.
export function nextSlice(input: SliceInput): NextSlice {
  const { goal, held, instrument, mark, book, execution } = input;
  const change = sub(goal, held);
  if (change === 0n) return { kind: "done" };
  const reduceOnly = reducesFirst(held, goal);
  const side = change > 0n ? "buy" : "sell";
  const whole = reduceOnly ? min(abs(change), abs(held)) : abs(change);
  if (!reduceOnly && mul(whole, mark) < instrument.minNotional) {
    return { kind: "done" };
  }
  const levels = side === "buy" ? book.asks : book.bids;
  const best = levels[0]?.price;
  if (best === undefined) {
    return { kind: "wait", reason: "nobody on the other side" };
  }
  const price = limitPrice(instrument, side, best, execution.slippage);
  const depth = depthTo(levels, side, price);
  const room = mul(depth, fromFloat(execution.participation, "down"), "down");
  // The gate measures an order at the worse of its price and the mark.
  const dearest = max(price, mark);
  const most = toNumber(input.maxOrderNotional) / toNumber(dearest);
  const size = roundSize(
    instrument,
    min(whole, min(room, fromFloat(most, "down"))),
  );
  if (size === 0n) {
    return { kind: "wait", reason: "the book is too thin for one lot" };
  }
  if (!reduceOnly && mul(size, price, "down") < instrument.minNotional) {
    return { kind: "wait", reason: "the book is too thin for an order" };
  }
  return { kind: "send", slice: { side, size, price, reduceOnly } };
}

// Never further from the best price than the slippage, unless not even the
// best price is one an order may have.
function limitPrice(
  instrument: Instrument,
  side: "buy" | "sell",
  best: Fixed,
  slippage: number,
): Fixed {
  const isBuy = side === "buy";
  const factor = fromFloat(isBuy ? 1 + slippage : 1 - slippage);
  const near = roundPrice(
    instrument,
    mul(best, factor, isBuy ? "floor" : "ceil"),
    isBuy ? "floor" : "ceil",
  );
  if (isBuy ? near >= best : near <= best && near > 0n) return near;
  return isPrice(instrument, best)
    ? best
    : roundPrice(instrument, best, isBuy ? "ceil" : "floor");
}

export function depthTo(
  levels: readonly BookLevel[],
  side: "buy" | "sell",
  price: Fixed,
): Fixed {
  let depth = 0n;
  for (const level of levels) {
    if (side === "buy" ? level.price > price : level.price < price) break;
    depth += level.size;
  }
  return depth as Fixed;
}

// What a taker would get now, for a book in shadow. Nothing is taken from the
// levels, since nobody was there.
export function sweep(
  levels: readonly BookLevel[],
  side: "buy" | "sell",
  price: Fixed,
  size: Fixed,
): { readonly size: Fixed; readonly notional: Fixed } {
  let left: bigint = size;
  let notional = 0n;
  for (const level of levels) {
    if (left === 0n) break;
    if (side === "buy" ? level.price > price : level.price < price) break;
    const taken = min(left as Fixed, level.size);
    notional += mul(taken, level.price);
    left -= taken;
  }
  return { size: (size - left) as Fixed, notional: notional as Fixed };
}
