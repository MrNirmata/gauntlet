import { decoders } from "../base/decode.ts";
import { GauntletError } from "../base/errors.ts";
import { digest, type JsonObject } from "../base/json.ts";
import { alignCandles } from "../market/align.ts";
import type { CandleSeries } from "../market/types.ts";
import { Matrix } from "../stats/matrix.ts";

// Simple returns, because a loss is a position times a simple return. One row
// per step, the same steps for every symbol, no holes.
export type ReturnPanel = {
  readonly intervalMs: number;
  // When the last return was complete.
  readonly t: number;
  readonly symbols: readonly string[];
  readonly length: number;
  readonly returns: readonly Float64Array[];
};

export type PanelReport = {
  readonly panel: ReturnPanel;
  // Left out: too few candles to say anything.
  readonly short: readonly string[];
};

const MAX_ROWS = 5000;

// A symbol with less than minReturns of history is left out before the rest
// are aligned. One young listing would otherwise cut everybody's history down
// to its own.
export function returnPanel(
  series: readonly CandleSeries[],
  options: { readonly minReturns: number; readonly maxReturns?: number },
): PanelReport {
  const { minReturns, maxReturns = MAX_ROWS } = options;
  const long = series.filter((item) => item.length > minReturns);
  const short = series
    .filter((item) => item.length <= minReturns)
    .map((item) => item.symbol);
  if (long.length === 0) {
    throw new GauntletError(
      "invalid-argument",
      `no symbol has more than ${minReturns} candles`,
    );
  }
  const aligned = alignCandles(long, "common");
  const closes = long.map(
    ({ symbol }) => aligned.series.get(symbol)?.close as Float64Array,
  );
  const rows: number[] = [];
  for (let row = 1; row < aligned.length; row += 1) {
    const whole = closes.every(
      (close) =>
        (close[row - 1] as number) > 0 &&
        (close[row] as number) > 0 &&
        Number.isFinite((close[row] as number) / (close[row - 1] as number)),
    );
    if (whole) rows.push(row);
  }
  const kept = rows.slice(-Math.min(maxReturns, MAX_ROWS));
  const last = kept.at(-1);
  if (last === undefined) {
    throw new GauntletError(
      "invalid-argument",
      "the candles have no two steps in a row in common",
    );
  }
  return {
    short,
    panel: checkPanel({
      intervalMs: aligned.intervalMs,
      t: (aligned.t[last] as number) + aligned.intervalMs,
      symbols: long.map((item) => item.symbol),
      length: kept.length,
      returns: closes.map((close) =>
        Float64Array.from(
          kept,
          (row) => (close[row] as number) / (close[row - 1] as number) - 1,
        ),
      ),
    }),
  };
}

const MAX_SYMBOLS = 200;
const DAY_MS = 86_400_000;

export function checkPanel(panel: ReturnPanel): ReturnPanel {
  const bad = (reason: string): never => {
    throw new GauntletError("invalid-argument", `return history: ${reason}`);
  };
  const { intervalMs, symbols, length, returns } = panel;
  if (!(intervalMs >= 1 && intervalMs <= DAY_MS)) {
    bad("a step is at most a day");
  }
  if (!Number.isFinite(panel.t)) bad("it has no date");
  if (symbols.length === 0 || symbols.length > MAX_SYMBOLS) {
    bad(`it has 1 to ${MAX_SYMBOLS} symbols`);
  }
  if (new Set(symbols).size !== symbols.length) bad("a symbol is there twice");
  if (returns.length !== symbols.length) bad("a column per symbol");
  if (length < 1 || length > MAX_ROWS) bad(`it has 1 to ${MAX_ROWS} rows`);
  for (const column of returns) {
    if (column.length !== length) bad("the columns differ in length");
    if (!column.every((value) => value > -1 && value < Infinity)) {
      bad("a return is not a number above -1");
    }
  }
  return panel;
}

export function encodePanel(panel: ReturnPanel): JsonObject {
  return {
    intervalMs: panel.intervalMs,
    t: panel.t,
    symbols: panel.symbols,
    returns: panel.returns.map((column) => Array.from(column)),
  };
}

const panelDecoder = decoders.object({
  intervalMs: decoders.number(),
  t: decoders.number(),
  symbols: decoders.array(decoders.string()),
  returns: decoders.array(decoders.array(decoders.number())),
});

export const returnPanelDecoder = decoders.map(
  panelDecoder,
  (value): ReturnPanel =>
    checkPanel({
      ...value,
      length: value.returns[0]?.length ?? 0,
      returns: value.returns.map((column) => Float64Array.from(column)),
    }),
  "a history of returns",
);

export function panelDigest(panel: ReturnPanel): string {
  return digest(encodePanel(panel));
}

// The return of a portfolio with these values, row by row, in currency.
export function portfolioResults(
  panel: ReturnPanel,
  values: readonly number[],
): Float64Array {
  const results = new Float64Array(panel.length);
  panel.returns.forEach((column, index) => {
    const value = values[index] as number;
    if (value === 0) return;
    for (let row = 0; row < results.length; row += 1) {
      results[row] = (results[row] as number) + value * (column[row] as number);
    }
  });
  return results;
}

// Weights decay ^ age, adding up to one. The mean is taken to be zero: over a
// day it is far smaller than its own error.
export function ewmaCovariance(panel: ReturnPanel, decay: number): Matrix {
  const size = panel.symbols.length;
  const result = new Matrix(size, size);
  let total = 0;
  for (let row = 0; row < panel.length; row += 1) total = total * decay + 1;
  for (let i = 0; i < size; i += 1) {
    const x = panel.returns[i] as Float64Array;
    for (let j = 0; j <= i; j += 1) {
      const y = panel.returns[j] as Float64Array;
      let sum = 0;
      for (let row = 0; row < panel.length; row += 1) {
        sum = sum * decay + (x[row] as number) * (y[row] as number);
      }
      result.set(i, j, sum / total);
      result.set(j, i, sum / total);
    }
  }
  return result;
}

export type Shrunk = {
  readonly matrix: Matrix;
  // Weight of the target, 0 to 1.
  readonly intensity: number;
};

// Ledoit and Wolf, "Honey, I Shrunk the Sample Covariance Matrix" (2004). The
// target keeps every variance and gives all pairs the mean correlation. The
// names follow the paper: pi is the noise of the sample, rho how much of it
// the target shares, gamma the distance between the two.
export function ledoitWolf(panel: ReturnPanel): Shrunk {
  const size = panel.symbols.length;
  const rows = panel.length;
  const x = panel.returns.map((column) => {
    let sum = 0;
    for (const value of column) sum += value;
    const mean = sum / rows;
    return column.map((value) => value - mean);
  });
  const meanOf = (term: (row: number) => number): number => {
    let sum = 0;
    for (let row = 0; row < rows; row += 1) sum += term(row);
    return sum / rows;
  };
  const sample = new Matrix(size, size);
  for (let i = 0; i < size; i += 1) {
    const a = x[i] as Float64Array;
    for (let j = 0; j <= i; j += 1) {
      const b = x[j] as Float64Array;
      const value = meanOf((row) => (a[row] as number) * (b[row] as number));
      sample.set(i, j, value);
      sample.set(j, i, value);
    }
  }
  const deviation = Array.from({ length: size }, (_, i) =>
    Math.sqrt(sample.get(i, i)),
  );
  // A symbol that never moved has no correlation with anything.
  const over = (a: number, b: number): number => (b > 0 ? a / b : 0);
  let correlations = 0;
  for (let i = 0; i < size; i += 1) {
    for (let j = 0; j < i; j += 1) {
      const scale = (deviation[i] as number) * (deviation[j] as number);
      correlations += over(sample.get(i, j), scale);
    }
  }
  const pairs = (size * (size - 1)) / 2;
  const meanCorrelation = pairs === 0 ? 0 : correlations / pairs;
  const target = new Matrix(size, size);
  let pi = 0;
  let rho = 0;
  let gamma = 0;
  for (let i = 0; i < size; i += 1) {
    const a = x[i] as Float64Array;
    const own = sample.get(i, i);
    for (let j = 0; j < size; j += 1) {
      const b = x[j] as Float64Array;
      const covariance = sample.get(i, j);
      const noise =
        meanOf((row) => ((a[row] as number) * (b[row] as number)) ** 2) -
        covariance ** 2;
      pi += noise;
      if (i === j) {
        target.set(i, i, own);
        rho += noise;
        continue;
      }
      const scale = (deviation[i] as number) * (deviation[j] as number);
      target.set(i, j, meanCorrelation * scale);
      const theta =
        meanOf((row) => (a[row] as number) ** 3 * (b[row] as number)) -
        own * covariance;
      rho +=
        meanCorrelation *
        over(deviation[j] as number, deviation[i] as number) *
        theta;
      gamma += (covariance - target.get(i, j)) ** 2;
    }
  }
  const intensity =
    gamma > 0 ? Math.min(1, Math.max(0, (pi - rho) / gamma / rows)) : 0;
  const matrix = new Matrix(size, size);
  for (let at = 0; at < matrix.data.length; at += 1) {
    matrix.data[at] =
      intensity * (target.data[at] as number) +
      (1 - intensity) * (sample.data[at] as number);
  }
  return { matrix, intensity };
}

export function quadratic(matrix: Matrix, values: readonly number[]): number {
  const product = matrix.apply(values);
  let sum = 0;
  for (const [index, value] of values.entries()) {
    sum += value * (product[index] as number);
  }
  return Math.max(0, sum);
}
