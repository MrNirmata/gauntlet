import { GauntletError } from "../base/errors.ts";
import { chiSquare } from "../stats/distributions.ts";
import type { TestResult } from "../stats/types.ts";

// Whether the losses went past the value at risk as often as they should
// (Kupiec, 1995), and whether they did so one at a time (Christoffersen,
// 1998). exceeded has one entry per day.
export type VarBacktest = {
  readonly days: number;
  readonly exceedances: number;
  readonly expected: number;
  readonly coverage: TestResult;
  readonly independence: TestResult;
  // Both at once.
  readonly conditional: TestResult;
};

// n log p, with 0 log 0 = 0.
function term(n: number, p: number): number {
  return n === 0 ? 0 : n * Math.log(p);
}

function likelihood(misses: number, hits: number, p: number): number {
  return term(misses, 1 - p) + term(hits, p);
}

export function backtestVar(
  exceeded: readonly boolean[],
  level: number,
): VarBacktest {
  const days = exceeded.length;
  if (days < 2) {
    throw new GauntletError("invalid-argument", "a backtest needs two days");
  }
  if (!(level > 0 && level < 1)) {
    throw new GauntletError(
      "invalid-argument",
      `a level is between 0 and 1, not ${level}`,
    );
  }
  const p = 1 - level;
  const hits = exceeded.filter(Boolean).length;
  const coverage = -2 * (likelihood(days - hits, hits, p) - best(days, hits));

  // counts[a][b]: a day in state a followed by one in state b.
  const counts = [
    [0, 0],
    [0, 0],
  ];
  for (let day = 1; day < days; day += 1) {
    const from = counts[exceeded[day - 1] ? 1 : 0] as number[];
    const to = exceeded[day] ? 1 : 0;
    from[to] = (from[to] as number) + 1;
  }
  const [[n00, n01], [n10, n11]] = counts as [
    [number, number],
    [number, number],
  ];
  const independence =
    -2 *
    (best(days - 1, n01 + n11) - best(n00 + n01, n01) - best(n10 + n11, n11));

  const result = (
    test: string,
    statistic: number,
    freedom: number,
  ): TestResult => {
    // Rounding can put a statistic of zero just below it.
    const value = Math.max(0, statistic);
    return {
      test,
      statistic: value,
      pValue: chiSquare(freedom).sf(value),
      n: days,
    };
  };
  return {
    days,
    exceedances: hits,
    expected: days * p,
    coverage: result("Kupiec proportion of failures", coverage, 1),
    independence: result("Christoffersen independence", independence, 1),
    conditional: result(
      "Christoffersen conditional coverage",
      Math.max(0, coverage) + Math.max(0, independence),
      2,
    ),
  };
}

// The likelihood at the rate that was observed.
function best(n: number, hits: number): number {
  return n === 0 ? 0 : likelihood(n - hits, hits, hits / n);
}
