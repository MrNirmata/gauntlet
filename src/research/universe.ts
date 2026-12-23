import { decoders as d } from "../base/decode.ts";
import { GauntletError } from "../base/errors.ts";
import { gridOf, withSymbols } from "./data.ts";
import type { MarketData } from "./types.ts";

// all: every symbol of the dataset, for as long as each has candles.
// topByVolume: the ones that traded most in the first bars, which is a choice
//   somebody could have made at the time.
// symbols: a list. It was written by somebody who knew how things went, and
//   the universe gate runs the strategy on the rest as well.
export type Universe =
  | "all"
  | { readonly topByVolume: number; readonly bars: number }
  | { readonly symbols: readonly string[] };

export const universeDecoder = d.union(
  d.literal("all"),
  d.object({
    topByVolume: d.integer({ min: 1 }),
    bars: d.integer({ min: 1 }),
  }),
  d.object({
    symbols: d.array(d.string({ min: 1 }), { min: 1, max: 1000 }),
  }),
);

export function chooseUniverse(
  data: MarketData,
  universe: Universe,
  firstTested: number,
): MarketData {
  if (universe === "all") return data;
  if ("symbols" in universe) return withSymbols(data, universe.symbols);
  const { topByVolume, bars } = universe;
  if (bars > firstTested) {
    throw new GauntletError(
      "invalid-config",
      `the universe is chosen on ${bars} bars, and testing starts after ${firstTested}`,
    );
  }
  const traded = gridOf(data).symbols.map(({ symbol, candles, present }) => {
    let sum = 0;
    for (let bar = 0; bar < Math.min(bars, candles.length); bar += 1) {
      if (present[bar] !== 1) continue;
      sum += (candles.volume[bar] as number) * (candles.close[bar] as number);
    }
    return { symbol, sum };
  });
  const chosen = traded
    .filter(({ sum }) => sum > 0)
    // Equal volumes in order of name, so the choice does not hang on the
    // order of the files.
    .sort((a, b) => b.sum - a.sum || (a.symbol < b.symbol ? -1 : 1))
    .slice(0, topByVolume)
    .map(({ symbol }) => symbol);
  return withSymbols(data, chosen);
}

// Whether the study trades less than the dataset by somebody's choice.
export function isPicked(universe: Universe, data: MarketData): boolean {
  return (
    universe !== "all" &&
    "symbols" in universe &&
    new Set(universe.symbols).size < data.candles.size
  );
}
