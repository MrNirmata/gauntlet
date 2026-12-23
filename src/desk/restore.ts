import type { Clock } from "../base/clock.ts";
import { GauntletError } from "../base/errors.ts";
import {
  abs,
  add,
  type Fixed,
  fixed,
  mul,
  neg,
  sub,
  ZERO,
} from "../base/fixed.ts";
import type { Instrument } from "../market/index.ts";
import { type PaperVenue, roundPrice, roundSize } from "../venue/index.ts";
import { bookOf } from "./state.ts";

// What PaperVenue calls its account.
const ACCOUNT = "paper";
const LOT = 100_000_000n;
const SPARE = fixed(1000);

export type Books = {
  readonly cash: Fixed;
  readonly positions: ReadonlyMap<string, Fixed>;
};

// The account of a paper venue is gone when its process ends, and the fills
// are in the journal. This gives a new venue the positions and the cash of
// the books, to the last unit. It trades them from the street at the mark, on
// a loan that is taken back at the end, before a gate listens: for the gate
// nothing happened. Entry prices are those of now, so the profit so far is in
// the cash. Orders that rested are not placed again.
export function restoreAccount(
  venue: PaperVenue,
  books: Books,
  marks: ReadonlyMap<string, Fixed>,
  clock: Clock,
): void {
  const { exchange } = venue;
  const instruments = new Map(
    exchange.instruments.map((item) => [item.symbol, item]),
  );
  const plan = [...books.positions].map(([symbol, size]) => {
    const instrument = instruments.get(symbol);
    const mark = marks.get(symbol);
    if (instrument === undefined || mark === undefined) {
      throw new GauntletError(
        "not-found",
        `the journal holds a position in ${symbol}, and the market does not show it`,
      );
    }
    return { instrument, size, price: roundPrice(instrument, mark, "ceil") };
  });
  let loan = SPARE;
  for (const { size, price } of plan) {
    loan = add(loan, mul(mul(abs(size), price), fixed(4)));
  }
  exchange.deposit(ACCOUNT, loan);
  plan.forEach((item, at) => {
    acquire(venue, item, `restore/${at + 1}`, clock.now());
  });

  const now = bookOf(venue.account());
  const wrong = plan.find(
    ({ instrument, size }) =>
      now.holdings.find((item) => item.symbol === instrument.symbol)?.size !==
      size,
  );
  if (wrong !== undefined) {
    throw new GauntletError(
      "internal",
      `the position in ${wrong.instrument.symbol} could not be restored`,
    );
  }
  const difference = sub(books.cash, now.cash);
  if (difference > 0n) exchange.deposit(ACCOUNT, difference);
  if (difference < 0n) exchange.withdraw(ACCOUNT, neg(difference));
}

// One that is too small to be opened is opened larger and cut down.
function acquire(
  venue: PaperVenue,
  item: {
    readonly instrument: Instrument;
    readonly size: Fixed;
    readonly price: Fixed;
  },
  id: string,
  t: number,
): void {
  const { instrument, size, price } = item;
  const { symbol, minNotional } = instrument;
  const isLong = size > 0n;
  const least = add(
    roundSize(instrument, ((minNotional * LOT) / price) as Fixed),
    fixed(1),
  );
  const isSmall = mul(abs(size), price) < minNotional;
  const extra = isSmall ? least : ZERO;
  const total = add(abs(size), extra);
  const trade = (name: string, buys: boolean, amount: Fixed): void => {
    const level = { price, size: amount, orders: 1 };
    venue.push({
      type: "book",
      book: {
        symbol,
        t,
        bids: buys ? [] : [level],
        asks: buys ? [level] : [],
      },
    });
    venue.exchange.place(ACCOUNT, {
      clientId: name,
      symbol,
      side: buys ? "buy" : "sell",
      size: amount,
      price,
      tif: "ioc",
      reduceOnly: name !== id,
    });
  };
  venue.push({ type: "mark", t, symbol, mark: price });
  trade(id, isLong, total);
  if (extra > 0n) trade(`${id}/cut`, !isLong, extra);
}
