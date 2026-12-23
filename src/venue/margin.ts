import { invariant } from "../base/errors.ts";
import { abs, type Fixed, ONE } from "../base/fixed.ts";
import {
  initialMargin,
  type LedgerAccount,
  notionalOf,
  type Slot,
  slotOf,
  unrealized,
} from "./ledger.ts";
import type { MarginTier } from "./rules.ts";

type Tier = {
  readonly above: Fixed;
  readonly below: Fixed | undefined;
  readonly maxLeverage: number;
  // Keeps the maintenance margin continuous from one tier to the next.
  readonly deduction: Fixed;
};

export type Tiers = readonly Tier[];

// What margin needs to know of a market.
export type Priced = {
  readonly tiers: Tiers;
  readonly mark: Fixed | undefined;
};

export function compileTiers(tiers: readonly MarginTier[]): Tiers {
  const compiled: Tier[] = [];
  let deduction = 0n;
  for (const [index, tier] of tiers.entries()) {
    const before = tiers[index - 1];
    if (before) {
      // above * (rate of this tier - rate of the one before), and the rate is
      // 1 / (2 * leverage).
      const now = BigInt(tier.maxLeverage);
      const then = BigInt(before.maxLeverage);
      deduction += (tier.above * (then - now)) / (2n * now * then);
    }
    compiled.push({
      above: tier.above,
      below: tiers[index + 1]?.above,
      maxLeverage: tier.maxLeverage,
      deduction: deduction as Fixed,
    });
  }
  return compiled;
}

function tierAt(tiers: Tiers, notional: Fixed): Tier {
  for (let index = tiers.length - 1; index > 0; index -= 1) {
    const tier = tiers[index] as Tier;
    if (notional > tier.above) return tier;
  }
  return tiers[0] as Tier;
}

export function maxLeverageAt(tiers: Tiers, notional: Fixed): number {
  return tierAt(tiers, notional).maxLeverage;
}

// Half the initial margin at the highest leverage of the tier, rounded up.
export function maintenanceMargin(tiers: Tiers, notional: Fixed): Fixed {
  const tier = tierAt(tiers, notional);
  return (initialMargin(notional, 2 * tier.maxLeverage) -
    tier.deduction) as Fixed;
}

export function markOf(market: Priced): Fixed {
  invariant(market.mark !== undefined, "no mark price");
  return market.mark;
}

export function markNotional(slot: Slot, market: Priced): Fixed {
  return abs(notionalOf(slot.size, markOf(market)));
}

export function isolatedEquity(slot: Slot, market: Priced): Fixed {
  return (slot.margin + unrealized(slot, markOf(market))) as Fixed;
}

// Collateral shared by the cross positions, with their unrealized result.
export function crossEquity(
  account: LedgerAccount,
  markets: readonly Priced[],
): Fixed {
  let equity: bigint = account.balance;
  for (const [index, slot] of account.slots.entries()) {
    if (slot.size === 0n || slot.isolated) continue;
    equity += unrealized(slot, markOf(markets[index] as Priced));
  }
  return equity as Fixed;
}

export function crossMaintenance(
  account: LedgerAccount,
  markets: readonly Priced[],
): Fixed {
  let total = 0n;
  for (const [index, slot] of account.slots.entries()) {
    if (slot.size === 0n || slot.isolated) continue;
    const market = markets[index] as Priced;
    total += maintenanceMargin(market.tiers, markNotional(slot, market));
  }
  return total as Fixed;
}

// What the cross positions tie up at the leverage they are set to.
export function crossInitial(
  account: LedgerAccount,
  markets: readonly Priced[],
  except = -1,
): Fixed {
  let total = 0n;
  for (const [index, slot] of account.slots.entries()) {
    if (slot.size === 0n || slot.isolated || index === except) continue;
    total += initialMargin(
      markNotional(slot, markets[index] as Priced),
      slot.leverage,
    );
  }
  return total as Fixed;
}

// The mark price at which the collateral of the position equals its
// maintenance margin, everything else unchanged. Rounded towards the
// position, so the price named here is never too optimistic.
export function liquidationPrice(
  account: LedgerAccount,
  index: number,
  markets: readonly Priced[],
): Fixed | undefined {
  const slot = slotOf(account, index);
  if (slot.size === 0n) return undefined;
  const market = markets[index] as Priced;
  const mark = markOf(market);
  let spare: bigint;
  if (slot.isolated) {
    spare = isolatedEquity(slot, market);
  } else {
    const own = maintenanceMargin(market.tiers, markNotional(slot, market));
    spare =
      crossEquity(account, markets) - crossMaintenance(account, markets) + own;
  }
  const size = abs(slot.size);
  const value = notionalOf(size, mark);
  let nearest: Fixed | undefined;
  for (const tier of market.tiers) {
    // Long: spare + size (p - mark) = size p / 2L - deduction.
    // Short: spare - size (p - mark) = size p / 2L - deduction.
    const twice = 2n * BigInt(tier.maxLeverage);
    const long = slot.size > 0n;
    const top =
      (long ? value - spare - tier.deduction : value + spare + tier.deduction) *
      ONE *
      twice;
    const bottom = size * (long ? twice - 1n : twice + 1n);
    if (top <= 0n) return undefined;
    const price = (long ? (top + bottom - 1n) / bottom : top / bottom) as Fixed;
    const notional = (size * price) / ONE;
    // Rounding can put a price on a boundary just outside both tiers. The
    // margin is continuous there, so either price is right.
    if (notional < tier.above) return nearest ?? price;
    if (tier.below === undefined || notional <= tier.below) return price;
    nearest = price;
  }
  return nearest;
}
