import { GauntletError } from "../base/errors.ts";

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
export const YEAR_MS = 365 * DAY_MS;

// The intervals Hyperliquid serves, except 1M, which has no fixed length.
// Every one of them opens on a multiple of itself since the epoch, so 1w opens
// on a Thursday.
const INTERVALS = {
  "1m": 60_000,
  "3m": 3 * 60_000,
  "5m": 5 * 60_000,
  "15m": 15 * 60_000,
  "30m": 30 * 60_000,
  "1h": HOUR_MS,
  "2h": 2 * HOUR_MS,
  "4h": 4 * HOUR_MS,
  "8h": 8 * HOUR_MS,
  "12h": 12 * HOUR_MS,
  "1d": DAY_MS,
  "3d": 3 * DAY_MS,
  "1w": 7 * DAY_MS,
} as const;

export type CandleInterval = keyof typeof INTERVALS;

export const CANDLE_INTERVALS = Object.keys(
  INTERVALS,
) as readonly CandleInterval[];

export function intervalMs(interval: CandleInterval): number {
  return INTERVALS[interval];
}

export function parseInterval(text: string): CandleInterval {
  if (!Object.hasOwn(INTERVALS, text)) {
    throw new GauntletError(
      "invalid-argument",
      `the interval is one of ${CANDLE_INTERVALS.join(", ")}, not ${text}`,
    );
  }
  return text as CandleInterval;
}

export type TimeRange = {
  readonly from: number;
  // Not included.
  readonly to: number;
};

// The parts of [from, to) on the interval's grid that no time in `times`
// covers. times is sorted.
export function missingRanges(
  times: ArrayLike<number>,
  stepMs: number,
  range: TimeRange,
): TimeRange[] {
  const missing: TimeRange[] = [];
  let expected = Math.ceil(range.from / stepMs) * stepMs;
  for (let index = 0; index < times.length; index += 1) {
    const t = times[index] as number;
    if (t < expected) continue;
    if (t >= range.to) break;
    if (t > expected) missing.push({ from: expected, to: t });
    expected = t + stepMs;
  }
  // A last step that does not fit whole into the range was not asked for.
  const end = Math.floor(range.to / stepMs) * stepMs;
  if (expected < end) missing.push({ from: expected, to: end });
  return missing;
}

export function isoTime(ms: number): string {
  return new Date(ms).toISOString().replace(".000Z", "Z");
}
