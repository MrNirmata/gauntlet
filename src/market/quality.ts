import type { Dataset } from "./dataset.ts";
import { HOUR_MS, isoTime } from "./interval.ts";
import type { StoredCandles } from "./series.ts";
import type { CandleSeries, FundingSeries } from "./types.ts";

export type Severity = "error" | "warning";

export type QualityCheck =
  | "not-finite"
  | "out-of-order"
  | "duplicate"
  | "misaligned"
  | "gap"
  | "ohlc"
  | "negative-volume"
  | "zero-volume"
  | "outlier"
  | "funding-cap";

export type QualityIssue = {
  // error: the rows contradict themselves or the exchange's rules, and a study
  // of them is a study of the mistake. warning: they can be true, and somebody
  // should know.
  readonly severity: Severity;
  readonly check: QualityCheck;
  readonly symbol: string;
  readonly series: "candles" | "funding";
  readonly count: number;
  // The first few times it happened.
  readonly at: readonly number[];
  readonly detail: string;
};

export type QualityReport = {
  // No errors. There can be warnings.
  readonly ok: boolean;
  readonly rows: number;
  readonly issues: readonly QualityIssue[];
};

export type QualityOptions = {
  // Candles in a row without a trade before they are reported.
  readonly zeroVolumeRun: number;
  // In deviations from the median. checkOutliers says how they are measured.
  readonly outlierZ: number;
};

export const DEFAULT_QUALITY: QualityOptions = {
  zeroVolumeRun: 3,
  outlierZ: 12,
};

// "Funding on Hyperliquid is capped at 0.5%/hour", and the cap does not depend
// on the asset. Older documentation said 4%.
export const FUNDING_CAP_PER_HOUR = 0.005;

const MAX_EXAMPLES = 5;
// The last time a Date can hold.
const MAX_DATE = 8.64e15;
// Turns a median absolute deviation, or a mean one, into the standard
// deviation of a normal distribution with the same spread.
const MAD_TO_SD = 1.4826;
const MEAN_DEVIATION_TO_SD = 1.2533;

class Findings {
  readonly #issues = new Map<
    QualityCheck,
    { severity: Severity; count: number; at: number[]; detail: string }
  >();

  // The detail of the first one is the one that is kept.
  add(
    check: QualityCheck,
    severity: Severity,
    t: number,
    detail: string,
    count = 1,
  ): void {
    const issue = this.#issues.get(check);
    if (issue === undefined) {
      this.#issues.set(check, { severity, count, at: [t], detail });
      return;
    }
    issue.count += count;
    if (issue.at.length < MAX_EXAMPLES) issue.at.push(t);
  }

  finish(symbol: string, series: QualityIssue["series"]): QualityIssue[] {
    return [...this.#issues].map(([check, issue]) => ({
      check,
      symbol,
      series,
      ...issue,
    }));
  }
}

// Works on columns as they are, in any order, because the point is to find out
// what is wrong with them. A series that loadDataset returned is in order.
export function checkCandles(
  series: CandleSeries,
  options: QualityOptions = DEFAULT_QUALITY,
): QualityIssue[] {
  const found = new Findings();
  checkTimes(series, series.intervalMs, found);
  let quiet = 0;
  for (let index = 0; index < series.length; index += 1) {
    const t = series.t[index] as number;
    const open = series.open[index] as number;
    const high = series.high[index] as number;
    const low = series.low[index] as number;
    const close = series.close[index] as number;
    const volume = series.volume[index] as number;
    if (![open, high, low, close, volume].every(Number.isFinite)) {
      found.add("not-finite", "error", t, "a value is not a number");
      quiet = 0;
      continue;
    }
    const wrong =
      low <= 0
        ? `low ${low} is not above zero`
        : high < low
          ? `high ${high} is under low ${low}`
          : high < Math.max(open, close)
            ? `high ${high} is under open ${open} or close ${close}`
            : low > Math.min(open, close)
              ? `low ${low} is over open ${open} or close ${close}`
              : undefined;
    if (wrong !== undefined) found.add("ohlc", "error", t, wrong);
    if (volume < 0) {
      found.add("negative-volume", "error", t, `volume ${volume}`);
    }
    quiet = volume === 0 ? quiet + 1 : 0;
    if (quiet === options.zeroVolumeRun) {
      const start = series.t[index - quiet + 1] as number;
      const detail = `${quiet} or more candles in a row without a trade`;
      found.add("zero-volume", "warning", start, detail);
    }
  }
  checkOutliers(series, options.outlierZ, found);
  return found.finish(series.symbol, "candles");
}

function checkTimes(
  series: { readonly length: number; readonly t: Float64Array },
  stepMs: number,
  found: Findings,
): void {
  const seen = new Set<number>();
  let latest = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < series.length; index += 1) {
    const t = series.t[index] as number;
    if (!Number.isSafeInteger(t) || Math.abs(t) > MAX_DATE) {
      found.add("not-finite", "error", t, "a time is not whole milliseconds");
      continue;
    }
    if (t % stepMs !== 0) {
      const detail = `${isoTime(t)} is not on the grid of ${stepMs}ms`;
      found.add("misaligned", "error", t, detail);
    }
    if (seen.has(t)) {
      found.add("duplicate", "error", t, `${isoTime(t)} is there twice`);
    } else if (t < latest) {
      const detail = `${isoTime(t)} comes after ${isoTime(latest)}`;
      found.add("out-of-order", "error", t, detail);
    }
    seen.add(t);
    latest = Math.max(latest, t);
  }
  const times = [...seen].sort((a, b) => a - b);
  for (let index = 1; index < times.length; index += 1) {
    const before = times[index - 1] as number;
    const missing =
      Math.round(((times[index] as number) - before) / stepMs) - 1;
    if (missing < 1) continue;
    const from = before + stepMs;
    const detail = `${missing} missing from ${isoTime(from)}`;
    found.add("gap", "warning", from, detail, missing);
  }
}

// Median and median absolute deviation: a mean and a standard deviation are
// moved by the very outlier they are asked about.
function checkOutliers(
  series: CandleSeries,
  threshold: number,
  found: Findings,
): void {
  const returns: { t: number; value: number }[] = [];
  for (let index = 1; index < series.length; index += 1) {
    const t = series.t[index] as number;
    // A move across a gap is a move over a longer time.
    if (t - (series.t[index - 1] as number) !== series.intervalMs) continue;
    const value = Math.log(
      (series.close[index] as number) / (series.close[index - 1] as number),
    );
    if (Number.isFinite(value)) returns.push({ t, value });
  }
  if (returns.length < 20) return;
  const centre = median(returns.map(({ value }) => value));
  const distances = returns.map(({ value }) => Math.abs(value - centre));
  let scale = MAD_TO_SD * median(distances);
  // More than half of the returns are equal, as in a market that hardly
  // trades. The median says nothing about the rest then.
  if (scale === 0) {
    const total = distances.reduce((sum, value) => sum + value, 0);
    scale = (MEAN_DEVIATION_TO_SD * total) / distances.length;
  }
  if (scale === 0) return;
  returns.forEach(({ t, value }, index) => {
    const z = (distances[index] as number) / scale;
    if (z <= threshold) return;
    const percent = (Math.expm1(value) * 100).toFixed(2);
    const detail = `${percent}% in one candle, ${z.toFixed(1)} deviations from the median`;
    found.add("outlier", "warning", t, detail);
  });
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN;
  const sorted = Float64Array.from(values).sort();
  const middle = sorted.length >> 1;
  const upper = sorted[middle] as number;
  return sorted.length % 2 === 1
    ? upper
    : ((sorted[middle - 1] as number) + upper) / 2;
}

export function checkFunding(
  series: FundingSeries,
  intervalMs = HOUR_MS,
): QualityIssue[] {
  const found = new Findings();
  checkTimes(series, intervalMs, found);
  const cap = (FUNDING_CAP_PER_HOUR * intervalMs) / HOUR_MS;
  for (let index = 0; index < series.length; index += 1) {
    const t = series.t[index] as number;
    const rate = series.rate[index] as number;
    if (!Number.isFinite(rate)) {
      found.add("not-finite", "error", t, "a rate is not a number");
    } else if (Math.abs(rate) > cap) {
      const detail = `${rate} is over the cap of ${cap}`;
      found.add("funding-cap", "error", t, detail);
    }
  }
  return found.finish(series.symbol, "funding");
}

export function checkDataset(
  dataset: Pick<Dataset, "candles" | "funding" | "instruments">,
  options: QualityOptions = DEFAULT_QUALITY,
): QualityReport {
  const issues: QualityIssue[] = [];
  let rows = 0;
  for (const series of dataset.candles.values()) {
    issues.push(...checkCandles(series, options));
    rows += series.length;
  }
  for (const series of dataset.funding.values()) {
    const instrument = dataset.instruments.get(series.symbol);
    issues.push(...checkFunding(series, instrument?.fundingIntervalMs));
    rows += series.length;
  }
  return {
    ok: issues.every(({ severity }) => severity !== "error"),
    rows,
    issues,
  };
}

// none: gaps stay gaps. previous-close: a flat candle without volume at the
// last close, which is all that was known at the time. There is no
// interpolation, because it draws a line to a price from the future.
export type GapFill = "none" | "previous-close";

export type FilledCandles = {
  readonly series: StoredCandles;
  // 1 where the candle was made up.
  readonly filled: Uint8Array;
};

export function fillGaps(
  series: StoredCandles,
  method: GapFill = "none",
): FilledCandles {
  if (method === "none") {
    return { series, filled: new Uint8Array(series.length) };
  }
  const { intervalMs } = series;
  const rows: { from: number; t: number; made: boolean }[] = [];
  for (let index = 0; index < series.length; index += 1) {
    const t = series.t[index] as number;
    const before = rows.at(-1);
    for (
      let hole = (before?.t ?? t) + intervalMs;
      hole < t;
      hole += intervalMs
    ) {
      rows.push({ from: index - 1, t: hole, made: true });
    }
    rows.push({ from: index, t, made: false });
  }
  const price = (column: Float64Array): Float64Array =>
    Float64Array.from(
      rows,
      ({ from, made }) => (made ? series.close[from] : column[from]) as number,
    );
  const amount = (column: Float64Array): Float64Array =>
    Float64Array.from(rows, ({ from, made }) =>
      made ? 0 : (column[from] as number),
    );
  return {
    filled: Uint8Array.from(rows, ({ made }) => (made ? 1 : 0)),
    series: {
      symbol: series.symbol,
      intervalMs,
      length: rows.length,
      t: Float64Array.from(rows, ({ t }) => t),
      open: price(series.open),
      high: price(series.high),
      low: price(series.low),
      close: price(series.close),
      volume: amount(series.volume),
      trades: amount(series.trades),
    },
  };
}
