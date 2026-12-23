import { GauntletError } from "../base/errors.ts";
import {
  abs,
  add,
  type Fixed,
  max,
  min,
  mul,
  neg,
  ONE,
  sub,
  ZERO,
} from "../base/fixed.ts";
import type { OrderRequest } from "../venue/types.ts";
import type { SymbolInputs } from "./inputs.ts";

// Nobody knows which of the open orders will fill. Each symbol can end up
// anywhere from all sells filled and no buy to all buys filled and no sell,
// so a limit is held against the worst end of that range and never against
// the position alone.
export type Range = {
  readonly symbol: string;
  // Signed notional at the mark: now, and at the two ends.
  readonly now: Fixed;
  readonly low: Fixed;
  readonly high: Fixed;
  readonly maxLeverage: number;
};

export function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) {
    throw new GauntletError("unavailable", `${what} is not known`);
  }
  return value;
}

// Notional of an order: at its own price or at the mark, whichever is more. A
// waiting trigger order is worth what it will be when it fires.
export function orderValue(
  order: Pick<OrderRequest, "price" | "trigger">,
  size: Fixed,
  mark: Fixed,
): Fixed {
  const price = max(max(order.price, mark), order.trigger?.price ?? ZERO);
  return mul(size, price, "ceil");
}

// What the account has less of the moment the order fills at its limit: the
// distance to the mark on the wrong side, and the fee. Without this a caller
// could lose the collar on every order and stay inside every limit.
export function orderCost(
  order: Pick<OrderRequest, "price" | "side" | "trigger">,
  size: Fixed,
  mark: Fixed,
  feeRate: Fixed,
): Fixed {
  const from = order.trigger?.price ?? mark;
  const worse =
    order.side === "buy" ? sub(order.price, from) : sub(from, order.price);
  return add(
    mul(max(worse, ZERO), size, "ceil"),
    mul(orderValue(order, size, mark), feeRate, "ceil"),
  );
}

// The order is counted when it is given. Where the venue and the fills
// disagree about the position, the range covers both.
export function rangeOf(row: SymbolInputs, order?: OrderRequest): Range {
  const mark = need(row.mark, `the mark price of ${row.symbol}`);
  const position = need(row.position, `the position in ${row.symbol}`);
  const extra =
    order?.symbol === row.symbol ? orderValue(order, order.size, mark) : ZERO;
  const isBuy = order?.side === "buy";
  const buys = add(row.buyValue, isBuy ? extra : ZERO);
  const sells = add(row.sellValue, isBuy ? ZERO : extra);
  return {
    symbol: row.symbol,
    now: mul(position, mark),
    low: sub(mul(min(position, row.booked), mark, "floor"), sells),
    high: add(mul(max(position, row.booked), mark, "ceil"), buys),
    maxLeverage: need(row.instrument, `the listing of ${row.symbol}`)
      .maxLeverage,
  };
}

export function worstOf(range: Range): Fixed {
  return max(abs(range.low), abs(range.high));
}

export function grossOf(ranges: readonly Range[]): Fixed {
  return ranges.reduce((sum, range) => add(sum, worstOf(range)), ZERO);
}

export function netOf(ranges: readonly Range[]): Fixed {
  let low = ZERO;
  let high = ZERO;
  for (const range of ranges) {
    low = add(low, range.low);
    high = add(high, range.high);
  }
  return max(abs(low), abs(high));
}

// The share of one symbol when it ends at its worst and all others at their
// smallest.
export function concentrationOf(
  ranges: readonly Range[],
  symbol: string,
  floor: Fixed,
): { readonly part: Fixed; readonly whole: Fixed } {
  let part = ZERO;
  let others = ZERO;
  for (const range of ranges) {
    if (range.symbol === symbol) part = worstOf(range);
    else if (range.low > 0n || range.high < 0n) {
      others = add(others, min(abs(range.low), abs(range.high)));
    }
  }
  return { part, whole: max(floor, add(part, others)) };
}

// How far prices can go, as a fraction of the mark, before the equity is down
// to the maintenance margin. The venue liquidates at half of the initial
// margin at the highest leverage of the instrument. Three kinds of move are
// tried, and the nearest one counts: one symbol alone against its position,
// everything down, everything up. extra is maintenance margin the venue asks
// for beyond that rule.
export function liquidationDistance(
  ranges: readonly Range[],
  equity: Fixed,
  extra: Fixed,
): Fixed | undefined {
  const margin = (range: Range, value: Fixed): Fixed =>
    ((abs(value) + 2n * BigInt(range.maxLeverage) - 1n) /
      (2n * BigInt(range.maxLeverage))) as Fixed;
  const maintenance = ranges.reduce(
    (sum, range) => add(sum, margin(range, worstOf(range))),
    extra,
  );
  const spare = sub(equity, maintenance);
  if (spare <= 0n) return grossOf(ranges) > 0n ? ZERO : undefined;
  let nearest: Fixed | undefined;
  // slope is what the account comes closer to the margin per unit of the move:
  // the loss on the holding, less or plus the change of the margin itself.
  const tryMove = (slope: Fixed): void => {
    if (slope <= 0n) return;
    const distance = ((spare * ONE) / slope) as Fixed;
    nearest = nearest === undefined ? distance : min(nearest, distance);
  };
  const down = (range: Range): Fixed => {
    const value = range.high;
    return sub(value, margin(range, value));
  };
  const up = (range: Range): Fixed => {
    const value = range.low;
    return add(neg(value), margin(range, value));
  };
  let allDown = ZERO;
  let allUp = ZERO;
  for (const range of ranges) {
    if (range.high > 0n) tryMove(down(range));
    if (range.low < 0n) tryMove(up(range));
    allDown = add(allDown, down(range));
    allUp = add(allUp, up(range));
  }
  tryMove(allDown);
  tryMove(allUp);
  return nearest;
}

// An order strictly reduces when it is marked reduce-only, is against the
// position, and is, together with every other open order on its side, no
// larger than the position. However the fills fall, the position then ends
// between zero and where it is now. The venue's word on the position is not
// enough for a caller: the fills have to say the same.
export function reducesPosition(
  row: SymbolInputs,
  order: OrderRequest,
  trustVenue: boolean,
): boolean {
  if (!order.reduceOnly || row.position === undefined) return false;
  const pending = order.side === "buy" ? row.buySize : row.sellSize;
  const total = add(pending, order.size);
  const covers = (position: Fixed): boolean =>
    order.side === "sell" ? position >= total : neg(position) >= total;
  return covers(row.position) && (trustVenue || covers(row.booked));
}
