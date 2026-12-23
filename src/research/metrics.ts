import {
  longRunVariance,
  mean,
  type SharpeStats,
  sharpeStats,
  variance,
} from "../stats/index.ts";

// 0 when nothing moved: a strategy that never trades has no ratio, and it
// must not come out as a good one.
export function annualSharpe(
  returns: Float64Array,
  barsPerYear: number,
): number {
  if (returns.length < 2) return 0;
  const centre = mean(returns);
  const deviation = Math.sqrt(variance(returns));
  if (!(deviation > 1e-14 * Math.abs(centre))) return 0;
  return (centre / deviation) * Math.sqrt(barsPerYear);
}

// Counts fewer observations when returns follow each other. Positions that
// last for days make hours that are not independent, and a test that takes
// them so is too sure. It never counts more than there are.
export function dependentSharpeStats(returns: Float64Array): SharpeStats {
  const stats = sharpeStats(returns);
  const own = longRunVariance(returns, 0);
  const long = longRunVariance(returns);
  const n = Math.floor(stats.n * Math.min(1, long > 0 ? own / long : 1));
  return { ...stats, n: Math.max(2, n) };
}

// The largest fall from a high, as a fraction of it.
export function maxDrawdown(returns: Float64Array): number {
  let equity = 1;
  let top = 1;
  let worst = 0;
  for (const value of returns) {
    equity *= 1 + value;
    top = Math.max(top, equity);
    worst = Math.max(worst, 1 - equity / top);
  }
  return worst;
}

// Compounded over `size` bars each. A last part that is not full is left out.
export function blockReturns(
  returns: Float64Array,
  size: number,
): Float64Array {
  return Float64Array.from(
    { length: Math.floor(returns.length / size) },
    (_, block) => {
      let growth = 1;
      for (let at = block * size; at < (block + 1) * size; at += 1) {
        growth *= 1 + (returns[at] as number);
      }
      return growth - 1;
    },
  );
}

// The mean loss over the worst `share` of the values, as a positive number,
// and at least one value.
export function expectedShortfall(values: Float64Array, share: number): number {
  const count = Math.max(1, Math.floor(values.length * share));
  const worst = values.slice().sort().subarray(0, count);
  return -mean(worst);
}

export function sumOf(values: Float64Array): number {
  return values.reduce((sum, value) => sum + value, 0);
}
