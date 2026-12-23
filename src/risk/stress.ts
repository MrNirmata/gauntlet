import { GauntletError } from "../base/errors.ts";
import { type Fixed, toNumber } from "../base/fixed.ts";
import type { RiskConfig } from "./config.ts";
import type { RiskModel } from "./var.ts";

export type StressPosition = {
  readonly symbol: string;
  readonly size: Fixed;
  readonly mark: Fixed;
};

export type StressAccount = {
  readonly equity: Fixed;
  readonly maintenance: Fixed;
  readonly positions: readonly StressPosition[];
};

export type StressResult = {
  readonly name: string;
  // Quote currency. Negative is a loss. The cost of getting out is in it.
  readonly result: number;
  readonly equityAfter: number;
  // Absent when no equity is left to divide by.
  readonly leverageAfter?: number;
  // The equity is at or below the maintenance margin.
  readonly liquidated: boolean;
  readonly bySymbol: Readonly<Record<string, number>>;
};

export const CORRELATED = "all move together";
export const UNHEDGED = "every position is on the wrong side";

// The scenarios of the configuration, and two that every account gets. In the
// first, each symbol makes its own worst day at 99%, all in one direction,
// whichever is worse. In the second, no hedge holds. Neither needs a
// correlation, which is what fails on such a day.
export function runStress(
  account: StressAccount,
  config: RiskConfig,
  model: RiskModel | undefined,
): readonly StressResult[] {
  const { settings, scenarios } = config;
  // A symbol without a history moves by the assumed amount, as in the check.
  const usable =
    model !== undefined && model.panel.length >= settings.minReturns;
  const ownMove = (symbol: string): number =>
    usable && model.covers(symbol)
      ? Math.min(model.alone(symbol), 1)
      : settings.assumedMove;
  const named = scenarios.map(({ name, shocks, haircut }) =>
    shock(
      account,
      name,
      ({ symbol }) =>
        (Object.hasOwn(shocks, symbol) ? shocks[symbol] : shocks["*"]) ?? 0,
      haircut,
    ),
  );
  const [down, up] = [-1, 1].map((side) =>
    shock(account, CORRELATED, ({ symbol }) => side * ownMove(symbol), 0),
  ) as [StressResult, StressResult];
  return [
    ...named,
    down.result <= up.result ? down : up,
    shock(
      account,
      UNHEDGED,
      ({ symbol, size }) => (size > 0n ? -1 : 1) * ownMove(symbol),
      0,
    ),
  ];
}

function shock(
  account: StressAccount,
  name: string,
  moveOf: (position: StressPosition) => number,
  haircut: number,
): StressResult {
  let result = 0;
  let before = 0;
  let after = 0;
  const bySymbol: Record<string, number> = {};
  for (const position of account.positions) {
    const move = moveOf(position);
    if (!Number.isFinite(move) || move < -1) {
      throw new GauntletError(
        "invalid-argument",
        `${name} moves ${position.symbol} by ${move}`,
      );
    }
    const value = toNumber(position.size) * toNumber(position.mark);
    const left = Math.abs(value) * (1 + move);
    const own = value * move - left * haircut;
    bySymbol[position.symbol] = own;
    result += own;
    before += Math.abs(value);
    after += left;
  }
  const equityAfter = toNumber(account.equity) + result;
  // The margin moves with the notional. A tier that is passed on the way is
  // not seen here.
  const maintenance =
    before > 0 ? (toNumber(account.maintenance) * after) / before : 0;
  return {
    name,
    result,
    equityAfter,
    ...(equityAfter > 0 ? { leverageAfter: after / equityAfter } : {}),
    liquidated: after > 0 && equityAfter <= maintenance,
    bySymbol,
  };
}
