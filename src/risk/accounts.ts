import { GauntletError } from "../base/errors.ts";
import { type Fixed, formatFixed, sub } from "../base/fixed.ts";
import type { AccountState } from "../venue/types.ts";
import {
  type EquityCurve,
  observeEquity,
  startCurve,
  transferEquity,
} from "./equity.ts";
import type { RiskEvent } from "./events.ts";
import { FillBook } from "./fill-book.ts";
import { type Difference, describeDifference, equityOf } from "./reconcile.ts";

type Event<T extends RiskEvent["type"]> = Extract<
  RiskEvent,
  { readonly type: T }
>;

const MAX_REASON = 500;

export function cutText(text: unknown): string {
  return String(text).toWellFormed().slice(0, MAX_REASON);
}

// The books as the venue has them now. Without a curve the account has no
// past here, and its peak is what it has.
export function baselineOf(
  account: AccountState,
  t: number,
  by: string,
  reason: string,
  curve: EquityCurve = startCurve(t, account.equity),
): Event<"baseline"> {
  const book = FillBook.of(account);
  return {
    type: "baseline",
    t,
    by,
    reason: cutText(reason),
    cash: book.cash,
    positions: Object.fromEntries(
      book.symbols.map((symbol) => [symbol, book.position(symbol)]),
    ),
    curve,
  };
}

// Accepted only when it explains the difference between the books to the
// unit, and nothing else is wrong. A name is not enough to turn a loss into a
// withdrawal.
export function transferOf(
  fills: FillBook,
  account: AccountState,
  differences: readonly Difference[],
  amount: Fixed,
  t: number,
  by: string,
): Event<"transfer"> {
  const [only, ...others] = differences;
  const before = equityOf(fills, account);
  if (
    amount === 0n ||
    only?.kind !== "balance-drift" ||
    others.length > 0 ||
    account.equity - before !== amount
  ) {
    const found = differences.map(describeDifference).join("; ");
    throw new GauntletError(
      "denied",
      `a transfer of ${formatFixed(amount)} does not explain the account: ${found || "the books agree"}`,
    );
  }
  return { type: "transfer", t, by, amount, before };
}

// Money that nobody can explain counts as a transfer when it is there and as
// a loss when it is not.
export function adoptionOf(
  fills: FillBook,
  curve: EquityCurve,
  account: AccountState,
  markOf: (symbol: string) => Fixed | undefined,
  t: number,
  by: string,
  reason: string,
): Event<"baseline"> {
  const marks = new Map(
    account.positions.map((item) => [item.symbol, item.markPrice]),
  );
  const expected = fills.equityAt((symbol) => {
    const mark = marks.get(symbol) ?? markOf(symbol);
    if (mark !== undefined) return mark;
    throw new GauntletError("unavailable", `no mark price of ${symbol}`);
  });
  const surplus = sub(account.equity, expected);
  const next =
    surplus > 0n
      ? transferEquity(curve, t, expected, surplus)
      : observeEquity(curve, t, account.equity);
  return baselineOf(account, t, by, reason, next);
}
