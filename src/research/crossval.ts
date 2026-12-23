import type { Matrix } from "../stats/index.ts";
import { annualSharpe } from "./metrics.ts";
import { combinatorialPurged } from "./splits.ts";

export type SelectionPaths = {
  // One yearly Sharpe ratio for each path.
  readonly sharpes: Float64Array;
  readonly splits: number;
};

// Choosing the best column is itself a fit, and this is its out-of-sample
// record. In each split the column with the best Sharpe ratio on the training
// rows is held over the test rows. Each path strings such pieces together
// into one whole history in which every bar was chosen for without being
// seen.
export function selectionPaths(
  returns: Matrix,
  options: {
    readonly groups: number;
    readonly testGroups: number;
    // Rows around the test part that are not trained on.
    readonly purge: number;
    readonly barsPerYear: number;
  },
): SelectionPaths {
  const { groups, testGroups, purge, barsPerYear } = options;
  const start = Uint32Array.from({ length: returns.rows }, (_, row) => row);
  const {
    splits,
    paths,
    groups: spans,
  } = combinatorialPurged(
    { start, end: start.map((row) => row + purge) },
    { groups, testGroups, embargo: 0 },
  );
  const chosen = splits.map(({ train }) => bestColumn(returns, train));
  const sharpes = paths.map((path) => {
    const joined = new Float64Array(returns.rows);
    path.forEach((split, group) => {
      const { from, to } = spans[group] as (typeof spans)[number];
      const column = chosen[split] as number;
      for (let row = from; row < to; row += 1) {
        joined[row] = returns.get(row, column);
      }
    });
    return annualSharpe(joined, barsPerYear);
  });
  return { sharpes: Float64Array.from(sharpes), splits: splits.length };
}

function bestColumn(returns: Matrix, rows: Uint32Array): number {
  let best = 0;
  let top = Number.NEGATIVE_INFINITY;
  for (let column = 0; column < returns.columns; column += 1) {
    const sharpe = annualSharpe(
      Float64Array.from(rows, (row) => returns.get(row, column)),
      1,
    );
    if (sharpe > top) {
      top = sharpe;
      best = column;
    }
  }
  return best;
}
