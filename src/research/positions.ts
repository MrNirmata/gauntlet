import { centredRanks } from "./features.ts";
import type { MarketView, Targets } from "./types.ts";

// The deviation of one bar's log return over the closes given, or undefined
// when a candle is missing or the price stood still.
export function volatilityOf(closes: Float64Array): number | undefined {
  const n = closes.length - 1;
  let sum = 0;
  let squares = 0;
  for (let at = 1; at <= n; at += 1) {
    const change = Math.log(
      (closes[at] as number) / (closes[at - 1] as number),
    );
    sum += change;
    squares += change * change;
  }
  const variance = (squares - (sum * sum) / n) / (n - 1);
  return variance > 0 && Number.isFinite(variance)
    ? Math.sqrt(variance)
    : undefined;
}

// Decides on every `every`th bar and keeps its targets in between. Trading a
// slow signal at every bar pays for noise.
export function paced(
  every: number,
  decide: (view: MarketView) => Targets,
): (view: MarketView) => Targets {
  let targets: Targets = new Map();
  let next = 0;
  return (view) => {
    if (view.index >= next) {
      targets = decide(view);
      next = view.index + every;
    }
    return targets;
  };
}

// Long the top third and short the bottom third by score, each position
// sized so that all have the same volatility, gross exposure 1. Fewer than
// three symbols have no top and bottom.
export function longShort(
  scores: ReadonlyMap<string, number>,
  volatility: ReadonlyMap<string, number>,
): Targets {
  const names = [...scores.keys()].filter((name) => volatility.has(name));
  if (names.length < 3) return new Map();
  const ranks = centredRanks(names.map((name) => scores.get(name) as number));
  // The outer third at each end, and one name at least.
  const edge =
    0.5 - Math.max(0, Math.floor(names.length / 3) - 1) / (names.length - 1);
  const raw = new Map<string, number>();
  let long = 0;
  let short = 0;
  names.forEach((name, index) => {
    const rank = ranks[index] as number;
    if (Math.abs(rank) < edge - 1e-9) return;
    const size = 1 / (volatility.get(name) as number);
    raw.set(name, Math.sign(rank) * size);
    if (rank > 0) long += size;
    else short += size;
  });
  // A tie can leave a side empty, and one side alone is a bet on the market.
  if (long === 0 || short === 0) return new Map();
  for (const [name, size] of raw) {
    raw.set(name, size / (2 * (size > 0 ? long : short)));
  }
  return raw;
}
