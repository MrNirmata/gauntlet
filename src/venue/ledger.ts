import { GauntletError, invariant } from "../base/errors.ts";
import { abs, type Fixed, ONE, ZERO } from "../base/fixed.ts";

// Who has what. The ledger does arithmetic and holds no opinion: whether a
// trade is allowed was decided before it gets here. The live exchange and a
// replay of its event log both write through these methods, so the two can
// differ only when the log is wrong.
//
// Conservation. A position is a size and a cost, never an average price. The
// notional of a trade is exact in units of 1e-8, because size and price
// together have at most six decimals. Closing part of a position moves part
// of the cost out, rounded, and the realized result is what is left over, so
// the rounding stays inside the position. Fees are rounded once and the fee
// account gets the same number that the trader pays. Funding is the one
// place with dust: payers are rounded up, receivers down, and the difference
// goes to the insurance fund.

export type AccountKind =
  | "trader"
  // Takes over positions that the book could not liquidate. Its balance is
  // the insurance fund.
  | "vault"
  // Stands for the rest of the world when the market comes from outside: a
  // recorded or a live book. It has no limits.
  | "street";

export type Slot = {
  // Signed. Negative is short.
  size: Fixed;
  // What was paid for the position, signed like the size.
  cost: Fixed;
  isolated: boolean;
  leverage: number;
  // Collateral of an isolated position. Zero for a cross one.
  margin: Fixed;
  // Funding paid since the position was opened. Negative when received.
  funding: Fixed;
};

export type LedgerAccount = {
  readonly id: string;
  readonly kind: AccountKind;
  // Free collateral. The margin of isolated positions is not in it.
  balance: Fixed;
  readonly slots: Slot[];
};

export type FundingPayment = {
  readonly account: string;
  // Positive when the account pays.
  readonly amount: Fixed;
};

export function notionalOf(size: Fixed, price: Fixed): Fixed {
  const product = size * price;
  const value = product / ONE;
  invariant(value * ONE === product, "a notional is finer than 1e-8");
  return value as Fixed;
}

export function unrealized(slot: Slot, mark: Fixed): Fixed {
  return (notionalOf(slot.size, mark) - slot.cost) as Fixed;
}

// The collateral an isolated position takes for a notional.
export function initialMargin(notional: Fixed, leverage: number): Fixed {
  const size = notional < 0n ? -notional : notional;
  const by = BigInt(leverage);
  return ((size + by - 1n) / by) as Fixed;
}

export class Ledger {
  readonly accounts = new Map<string, LedgerAccount>();
  readonly #leverages: readonly number[];
  #fees: Fixed = ZERO;
  #deposited: Fixed = ZERO;

  // The leverage each market starts an account on.
  constructor(leverages: readonly number[]) {
    this.#leverages = leverages;
  }

  get fees(): Fixed {
    return this.#fees;
  }

  // Deposits less withdrawals. Everything else only moves money around.
  get deposited(): Fixed {
    return this.#deposited;
  }

  open(id: string, kind: AccountKind): LedgerAccount {
    if (this.accounts.has(id)) {
      throw new GauntletError("conflict", `account ${id} exists`);
    }
    const account: LedgerAccount = {
      id,
      kind,
      balance: ZERO,
      slots: this.#leverages.map((leverage) => ({
        size: ZERO,
        cost: ZERO,
        isolated: false,
        leverage,
        margin: ZERO,
        funding: ZERO,
      })),
    };
    this.accounts.set(id, account);
    return account;
  }

  account(id: string): LedgerAccount {
    const account = this.accounts.get(id);
    if (!account) throw new GauntletError("not-found", `no account ${id}`);
    return account;
  }

  deposit(account: LedgerAccount, amount: Fixed): void {
    account.balance = (account.balance + amount) as Fixed;
    this.#deposited = (this.#deposited + amount) as Fixed;
  }

  // Between two accounts.
  move(from: LedgerAccount, to: LedgerAccount, amount: Fixed): void {
    from.balance = (from.balance - amount) as Fixed;
    to.balance = (to.balance + amount) as Fixed;
  }

  // From the balance into an isolated position, or back when negative.
  moveMargin(account: LedgerAccount, market: number, amount: Fixed): void {
    const slot = slotOf(account, market);
    account.balance = (account.balance - amount) as Fixed;
    slot.margin = (slot.margin + amount) as Fixed;
  }

  // Changes the position by delta at price and returns the realized result
  // before the fee.
  fill(
    account: LedgerAccount,
    market: number,
    delta: Fixed,
    price: Fixed,
    fee: Fixed,
  ): Fixed {
    const slot = slotOf(account, market);
    const { closing, opening } = split(slot.size, delta);
    let realized = ZERO;
    this.#fees = (this.#fees + fee) as Fixed;
    if (closing === 0n || !slot.isolated) {
      account.balance = (account.balance - fee) as Fixed;
    } else {
      slot.margin = (slot.margin - fee) as Fixed;
    }
    if (closing !== 0n) {
      const before = slot.size;
      const part = (slot.cost * closing) / before;
      // closing and the position have opposite signs, so part is minus the
      // cost that leaves.
      realized = (part - notionalOf(closing, price)) as Fixed;
      slot.cost = (slot.cost + part) as Fixed;
      slot.size = (slot.size + closing) as Fixed;
      if (slot.isolated) {
        slot.margin = (slot.margin + realized) as Fixed;
        const release =
          slot.size === 0n
            ? slot.margin
            : slot.margin > 0n
              ? (slot.margin * abs(closing)) / abs(before)
              : 0n;
        slot.margin = (slot.margin - release) as Fixed;
        account.balance = (account.balance + release) as Fixed;
      } else {
        account.balance = (account.balance + realized) as Fixed;
      }
      if (slot.size === 0n) slot.funding = ZERO;
    }
    if (opening !== 0n) {
      const value = notionalOf(opening, price);
      slot.size = (slot.size + opening) as Fixed;
      slot.cost = (slot.cost + value) as Fixed;
      if (slot.isolated) {
        this.moveMargin(account, market, initialMargin(value, slot.leverage));
      }
    }
    return realized;
  }

  // One settlement for everyone who holds the market. The dust goes to the
  // vault in the same step, so no state in between is short of it.
  fund(
    market: number,
    payments: readonly FundingPayment[],
    vault: LedgerAccount,
  ): void {
    let dust = 0n;
    for (const { account: id, amount } of payments) {
      const account = this.account(id);
      const slot = slotOf(account, market);
      dust += amount;
      slot.funding = (slot.funding + amount) as Fixed;
      if (slot.isolated) slot.margin = (slot.margin - amount) as Fixed;
      else account.balance = (account.balance - amount) as Fixed;
    }
    vault.balance = (vault.balance + dust) as Fixed;
  }

  // Counted from nothing each time. A running total would hide the mistake
  // it is there to find.
  audit(marks: readonly (Fixed | undefined)[]): Audit {
    let total: bigint = this.#fees;
    const open = marks.map(() => 0n);
    for (const account of this.accounts.values()) {
      total += account.balance;
      for (const [index, slot] of account.slots.entries()) {
        total += slot.margin;
        if (slot.size === 0n) {
          invariant(slot.cost === 0n, "a closed position has a cost");
          continue;
        }
        const mark = marks[index];
        invariant(mark !== undefined, "a position without a mark price");
        total += unrealized(slot, mark);
        open[index] = (open[index] as bigint) + slot.size;
      }
    }
    return {
      total: total as Fixed,
      deposited: this.#deposited,
      difference: (total - this.#deposited) as Fixed,
      netPositions: open as Fixed[],
    };
  }
}

export type Audit = {
  // Every balance and margin, the unrealized result, and the fees.
  readonly total: Fixed;
  readonly deposited: Fixed;
  // Zero, or money was made or lost by the arithmetic.
  readonly difference: Fixed;
  // Per market, all positions added up. Zero each.
  readonly netPositions: readonly Fixed[];
};

export function slotOf(account: LedgerAccount, market: number): Slot {
  const slot = account.slots[market];
  invariant(slot, `no market ${market}`);
  return slot;
}

// The part of delta that closes the position and the part that opens.
export function split(
  size: Fixed,
  delta: Fixed,
): { readonly closing: Fixed; readonly opening: Fixed } {
  if (size === 0n || size > 0n === delta > 0n) {
    return { closing: ZERO, opening: delta };
  }
  if (abs(delta) <= abs(size)) return { closing: delta, opening: ZERO };
  return { closing: -size as Fixed, opening: (delta + size) as Fixed };
}
