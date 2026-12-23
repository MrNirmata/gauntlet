import { GauntletError } from "../base/errors.ts";
import { div, type Fixed, max, ONE, sub, ZERO } from "../base/fixed.ts";

const DAY_MS = 86_400_000;

// What drawdown and daily loss are measured against.
export type EquityCurve = {
  readonly t: number;
  readonly equity: Fixed;
  // The highest equity, moved along with deposits and withdrawals.
  readonly peak: Fixed;
  // Days since the epoch, UTC.
  readonly day: number;
  readonly dayStart: Fixed;
};

export function utcDay(t: number): number {
  return Math.floor(t / DAY_MS);
}

export function startCurve(t: number, equity: Fixed): EquityCurve {
  return { t, equity, peak: equity, day: utcDay(t), dayStart: equity };
}

// The first look at a new day finds an equity that already has some of the
// day in it. The last one of the day before is the other estimate of the
// value at midnight, and the higher of the two is the one that cannot hide a
// loss.
export function observeEquity(
  curve: EquityCurve,
  t: number,
  equity: Fixed,
): EquityCurve {
  const day = utcDay(t);
  const rolled = day > curve.day;
  return {
    t: Math.max(t, curve.t),
    equity,
    peak: max(curve.peak, equity),
    day: rolled ? day : curve.day,
    dayStart: rolled ? max(curve.equity, equity) : curve.dayStart,
  };
}

// before is the equity without the transfer. The loss of the day is an amount
// and stays the same amount. The drawdown is a fraction and stays the same
// fraction, so the peak grows and shrinks with the account: 80 after a peak
// of 100 is down a fifth, and is still down a fifth after a deposit of 80.
export function transferEquity(
  curve: EquityCurve,
  t: number,
  before: Fixed,
  amount: Fixed,
): EquityCurve {
  const observed = observeEquity(curve, t, before);
  const after = (before + amount) as Fixed;
  if (after < 0n) {
    throw new GauntletError(
      "invalid-argument",
      "more was withdrawn than there was",
    );
  }
  const peak =
    before > 0n
      ? (((observed.peak * after + before - 1n) / before) as Fixed)
      : ((observed.peak + amount) as Fixed);
  return {
    ...observed,
    equity: after,
    peak: max(peak, after),
    dayStart: (observed.dayStart + amount) as Fixed,
  };
}

export function drawdown(peak: Fixed, equity: Fixed): Fixed {
  if (equity >= peak) return ZERO;
  // Nothing was ever there, and less than nothing is now.
  if (peak <= 0n) return ONE;
  return div(sub(peak, equity), peak, "ceil");
}

export function dayLoss(dayStart: Fixed, equity: Fixed): Fixed {
  return max(sub(dayStart, equity), ZERO);
}
