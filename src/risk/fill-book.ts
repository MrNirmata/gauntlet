import { type Fixed, mul, ZERO } from "../base/fixed.ts";
import type { AccountState, Fill } from "../venue/types.ts";

// The account as the fills say it is. It takes nothing from the venue's
// account but the state it started from, so when the two agree, two
// different sums came to the same number.
//
// There is no average price in it and no realized result. What was paid for
// a position is cash that left, and cash plus the positions at any prices is
// the equity at those prices, to the last unit.
export class FillBook {
  #cash: Fixed;
  readonly #positions: Map<string, Fixed>;

  constructor(cash: Fixed, positions: Iterable<readonly [string, Fixed]>) {
    this.#cash = cash;
    this.#positions = new Map(positions);
  }

  static of(account: AccountState): FillBook {
    let cash: bigint = account.equity;
    for (const { size, markPrice } of account.positions) {
      cash -= mul(size, markPrice);
    }
    return new FillBook(
      cash as Fixed,
      account.positions.map(({ symbol, size }) => [symbol, size] as const),
    );
  }

  fill(fill: Pick<Fill, "symbol" | "side" | "size" | "price" | "fee">): void {
    const delta = (fill.side === "buy" ? fill.size : -fill.size) as Fixed;
    this.#cash = (this.#cash - mul(delta, fill.price) - fill.fee) as Fixed;
    const size = (this.position(fill.symbol) + delta) as Fixed;
    if (size === 0n) this.#positions.delete(fill.symbol);
    else this.#positions.set(fill.symbol, size);
  }

  // Positive when the account pays.
  funding(amount: Fixed): void {
    this.#cash = (this.#cash - amount) as Fixed;
  }

  transfer(amount: Fixed): void {
    this.#cash = (this.#cash + amount) as Fixed;
  }

  position(symbol: string): Fixed {
    return this.#positions.get(symbol) ?? ZERO;
  }

  get cash(): Fixed {
    return this.#cash;
  }

  get symbols(): readonly string[] {
    return [...this.#positions.keys()];
  }

  equityAt(mark: (symbol: string) => Fixed): Fixed {
    let equity: bigint = this.#cash;
    for (const [symbol, size] of this.#positions) {
      equity += mul(size, mark(symbol));
    }
    return equity as Fixed;
  }

  static decode(value: {
    readonly cash: Fixed;
    readonly positions: Readonly<Record<string, Fixed>>;
  }): FillBook {
    return new FillBook(value.cash, Object.entries(value.positions));
  }
}
