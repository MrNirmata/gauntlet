import { type Fixed, max, ZERO } from "../base/fixed.ts";
import { freeMargin } from "./admission.ts";
import { initialMargin, slotOf, unrealized } from "./ledger.ts";
import {
  crossEquity,
  crossInitial,
  crossMaintenance,
  isolatedEquity,
  liquidationPrice,
  maintenanceMargin,
  markNotional,
  markOf,
} from "./margin.ts";
import type { Market } from "./market.ts";
import type { Order, Trader } from "./trader.ts";
import type { AccountState, Position } from "./types.ts";

// What an account looks like from outside.
export function accountState(
  trader: Trader,
  markets: readonly Market<Order>[],
  now: number,
): AccountState {
  const { account } = trader;
  let balance: bigint = account.balance;
  let equity: bigint = crossEquity(account, markets);
  let used: bigint = crossInitial(account, markets);
  let maintenance: bigint = crossMaintenance(account, markets);
  const positions: Position[] = [];
  for (const market of markets) {
    const slot = slotOf(account, market.index);
    if (slot.size === 0n) continue;
    const value = markNotional(slot, market);
    if (slot.isolated) {
      balance += slot.margin;
      equity += isolatedEquity(slot, market);
      used += slot.margin;
      maintenance += maintenanceMargin(market.tiers, value);
    }
    const liquidation = liquidationPrice(account, market.index, markets);
    positions.push({
      symbol: market.symbol,
      size: slot.size,
      entryPrice: ((slot.cost * 100_000_000n) / slot.size) as Fixed,
      markPrice: markOf(market),
      unrealizedPnl: unrealized(slot, markOf(market)),
      leverage: slot.leverage,
      marginUsed: slot.isolated
        ? slot.margin
        : initialMargin(value, slot.leverage),
      ...(liquidation === undefined ? {} : { liquidationPrice: liquidation }),
      fundingPaid: slot.funding,
    });
  }
  return {
    t: now,
    balance: balance as Fixed,
    equity: equity as Fixed,
    marginUsed: used as Fixed,
    maintenanceMargin: maintenance as Fixed,
    // Open orders hold margin back too, so this can be less than equity less
    // marginUsed.
    freeMargin: max(freeMargin(trader, markets), ZERO),
    positions,
  };
}

// What has to stay when collateral leaves: the initial margin, or a tenth of
// the notional when that is more.
export function transferRequirement(notional: Fixed, initial: Fixed): Fixed {
  return max(initial, ((notional + 9n) / 10n) as Fixed);
}

export function withdrawable(
  trader: Trader,
  markets: readonly Market<Order>[],
): Fixed {
  let value = 0n;
  for (const market of markets) {
    const slot = slotOf(trader.account, market.index);
    if (slot.size === 0n || slot.isolated) continue;
    value += markNotional(slot, market);
  }
  const equity = crossEquity(trader.account, markets);
  const held = (equity - freeMargin(trader, markets)) as Fixed;
  return (equity - transferRequirement(value as Fixed, held)) as Fixed;
}
