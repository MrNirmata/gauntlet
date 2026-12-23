import { toNumber } from "../base/fixed.ts";
import type { RiskSettings } from "./config.ts";
import { type Range, worstOf } from "./exposure.ts";
import type { Holding, RiskModel } from "./var.ts";

// With n symbols that can still end up in two places there are 2^n
// portfolios to measure.
const MAX_OPEN_SYMBOLS = 4;

export type WorstVar = {
  // One-day loss at 99%, in quote currency.
  readonly amount: number;
  readonly how: string;
};

// The value at risk of the worst portfolio that the open orders can lead to.
// It is convex in the holdings, so the worst one is at a corner. Past
// MAX_OPEN_SYMBOLS the symbols are added up as if nothing offset anything,
// which is never less.
//
// A symbol without enough history, or with one that is out of date, loses the
// assumed move, on top of the rest and with no offset.
export function worstVar(
  ranges: readonly Range[],
  now: number,
  settings: RiskSettings,
  model: RiskModel | undefined,
): WorstVar {
  const usable =
    model !== undefined &&
    model.panel.length >= settings.minReturns &&
    model.panel.t <= now &&
    now - model.panel.t <= settings.maxHistoryAgeMs;
  const held = ranges.filter((range) => worstOf(range) > 0n);
  const known = usable
    ? held.filter((range) => model.covers(range.symbol))
    : [];
  const unknown = held.filter((range) => !known.includes(range));
  let assumed = 0;
  for (const range of unknown) {
    assumed += toNumber(worstOf(range)) * settings.assumedMove;
  }
  const parts: string[] = [];
  let measured = 0;
  if (model !== undefined && known.length > 0) {
    const open = known.filter((range) => range.low !== range.high);
    if (open.length > MAX_OPEN_SYMBOLS) {
      for (const range of known) {
        measured += toNumber(worstOf(range)) * model.alone(range.symbol);
      }
      parts.push("the symbols added up without offsets");
    } else {
      let parametric = 0;
      let filtered = 0;
      for (const holdings of corners(known, open)) {
        const risk = model.measure(holdings);
        parametric = Math.max(parametric, risk.parametric.valueAtRisk);
        filtered = Math.max(filtered, risk.filtered.valueAtRisk);
      }
      measured = Math.max(parametric, filtered);
      parts.push(
        `the worse of parametric ${parametric.toFixed(2)} and filtered historical ${filtered.toFixed(2)}`,
      );
    }
  }
  if (unknown.length > 0) {
    const names = unknown.map((range) => range.symbol).join(", ");
    parts.push(
      `${names} without a usable history, assumed to lose ${settings.assumedMove * 100}% in a day`,
    );
  }
  return {
    amount: measured + assumed,
    how: parts.length === 0 ? "nothing is held" : parts.join("; "),
  };
}

function* corners(
  known: readonly Range[],
  open: readonly Range[],
): Generator<Holding[]> {
  for (let mask = 0; mask < 2 ** open.length; mask += 1) {
    yield known.map((range) => {
      const at = open.indexOf(range);
      const high = at !== -1 && (mask >> at) % 2 === 1;
      return {
        symbol: range.symbol,
        value: toNumber(high ? range.high : range.low),
      };
    });
  }
}
