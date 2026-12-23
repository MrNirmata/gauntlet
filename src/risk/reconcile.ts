import { type Fixed, formatFixed, ZERO } from "../base/fixed.ts";
import type { AccountState, OrderState } from "../venue/types.ts";
import type { FillBook } from "./fill-book.ts";
import type { OrderTable } from "./order-table.ts";

export type DifferenceKind =
  // The venue shows more filled on an order than the fills heard, or less.
  | "missing-fill"
  // An order, or a fill, that nothing here approved.
  | "unknown-order"
  // The sizes differ by more than the missing fills explain.
  | "position-mismatch"
  // Every size agrees and the money does not: a transfer nobody recorded, a
  // fee or a funding payment nobody heard of.
  | "balance-drift";

export type Difference = {
  readonly kind: DifferenceKind;
  // A client id, a symbol, or "account".
  readonly subject: string;
  // By the fills, and by the venue.
  readonly expected: string;
  readonly actual: string;
};

// Any difference holds back new orders. wait: it engages the kill switch when
// it is still there after the grace time, because news of a fill can come
// later than the account that has it. engage: at once. There is no innocent
// way to an order that nobody here approved. Somebody else has the account.
export const CONSEQUENCES: Readonly<Record<DifferenceKind, "wait" | "engage">> =
  {
    "missing-fill": "wait",
    "unknown-order": "engage",
    "position-mismatch": "wait",
    "balance-drift": "wait",
  };

export type Books = {
  readonly fills: FillBook;
  readonly account: AccountState;
  readonly orders: OrderTable;
  readonly venueOpen: readonly OrderState[];
  // Ids of fills that belong to no order.
  readonly strayFills: readonly string[];
};

// Zero tolerance, in units of 1e-8. A tolerance would have to be explained,
// and an attacker who knows it has it to spend.
export function reconcile(books: Books): readonly Difference[] {
  const { fills, account, orders, venueOpen } = books;
  const differences: Difference[] = [];
  const missing = new Map<string, bigint>();
  for (const { order, filled, heard, altered } of orders.all) {
    if (altered) {
      differences.push({
        kind: "unknown-order",
        subject: order.clientId,
        expected: "the order that was approved",
        actual: "another order under the same id",
      });
    }
    if (filled === heard) continue;
    differences.push({
      kind: "missing-fill",
      subject: order.clientId,
      expected: formatFixed(heard),
      actual: formatFixed(filled),
    });
    const size = filled - heard;
    missing.set(
      order.symbol,
      (missing.get(order.symbol) ?? 0n) + (order.side === "buy" ? size : -size),
    );
  }
  for (const { request } of venueOpen) {
    if (orders.get(request.clientId) !== undefined) continue;
    const ending = orders.ending(request.clientId);
    differences.push({
      kind: "unknown-order",
      subject: request.clientId,
      expected:
        ending === undefined ? "no such order" : `an order that is ${ending}`,
      actual: `open: ${request.side} ${formatFixed(request.size)} ${request.symbol}`,
    });
  }
  for (const id of books.strayFills) {
    differences.push({
      kind: "unknown-order",
      subject: id,
      expected: "no such order",
      actual: "a fill",
    });
  }
  const sizes = new Map(
    account.positions.map((position) => [position.symbol, position]),
  );
  let agree = missing.size === 0;
  for (const symbol of new Set([...sizes.keys(), ...fills.symbols])) {
    const actual = sizes.get(symbol)?.size ?? ZERO;
    const expected = fills.position(symbol);
    if (actual === expected) continue;
    agree = false;
    if (actual - expected === (missing.get(symbol) ?? 0n)) continue;
    differences.push({
      kind: "position-mismatch",
      subject: symbol,
      expected: formatFixed(expected),
      actual: formatFixed(actual),
    });
  }
  // With a size in doubt the money differs too, and says nothing new.
  if (agree) {
    const expected = equityOf(fills, account);
    if (expected !== account.equity) {
      differences.push({
        kind: "balance-drift",
        subject: "account",
        expected: formatFixed(expected),
        actual: formatFixed(account.equity),
      });
    }
  }
  return differences;
}

// The equity by the fills, at the marks the account was valued with.
export function equityOf(fills: FillBook, account: AccountState): Fixed {
  const marks = new Map(
    account.positions.map(({ symbol, markPrice }) => [symbol, markPrice]),
  );
  return fills.equityAt((symbol) => marks.get(symbol) ?? ZERO);
}

export function describeDifference(item: Difference): string {
  return `${item.kind} ${item.subject}: expected ${item.expected}, the venue has ${item.actual}`;
}
