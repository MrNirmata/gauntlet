import { GauntletError } from "../base/errors.ts";
import type { StrategySource } from "./decide.ts";
import { count, gridFrom, param } from "./parameters.ts";
import { longShort, paced, volatilityOf } from "./positions.ts";
import { rankerFactory } from "./ranker.ts";
import type { MarketView, Strategy, StrategyFactory } from "./types.ts";

function volatilities(view: MarketView, window: number): Map<string, number> {
  const result = new Map<string, number>();
  for (const symbol of view.symbols) {
    const value = volatilityOf(view.closes(symbol, window + 1));
    if (value !== undefined) result.set(symbol, value);
  }
  return result;
}

const LARGEST_POSITION = 1;

const timeSeriesMomentum: StrategyFactory = {
  name: "ts-momentum",
  describe:
    "Long what rose over the lookback and short what fell, each symbol sized to an equal share of the target volatility.",
  grid: gridFrom({
    lookback: [24, 72, 168, 336],
    volatilityWindow: [72, 168],
    every: [24],
    // Standard deviation of one bar of the whole account. 0.002 an hour is 19%
    // a year.
    target: [0.002],
  }),
  create(params): Strategy {
    const lookback = count(params, "lookback");
    const window = count(params, "volatilityWindow", 2);
    const target = param(params, "target");
    return {
      name: "ts-momentum",
      params,
      warmup: Math.max(lookback, window) + 1,
      decide: paced(count(params, "every"), (view) => {
        const targets = new Map<string, number>();
        const sizes = volatilities(view, window);
        for (const [symbol, volatility] of sizes) {
          const change = view.close(symbol) / view.close(symbol, lookback) - 1;
          if (!Number.isFinite(change) || change === 0) continue;
          const size = target / volatility / sizes.size;
          targets.set(
            symbol,
            Math.sign(change) * Math.min(LARGEST_POSITION, size),
          );
        }
        return targets;
      }),
    };
  },
};

const crossSectionalMomentum: StrategyFactory = {
  name: "xs-momentum",
  describe:
    "Long the third that rose most over the lookback and short the third that rose least, leaving out the last `skip` bars.",
  grid: gridFrom({
    lookback: [48, 96, 168, 336],
    skip: [0, 12],
    every: [24],
    volatilityWindow: [168],
  }),
  create(params): Strategy {
    const lookback = count(params, "lookback");
    const skip = count(params, "skip", 0);
    const window = count(params, "volatilityWindow", 2);
    return {
      name: "xs-momentum",
      params,
      warmup: Math.max(lookback + skip, window) + 1,
      decide: paced(count(params, "every"), (view) => {
        const scores = new Map<string, number>();
        for (const symbol of view.symbols) {
          const change =
            view.close(symbol, skip) / view.close(symbol, skip + lookback);
          if (Number.isFinite(change)) scores.set(symbol, change);
        }
        return longShort(scores, volatilities(view, window));
      }),
    };
  },
};

const shortTermReversal: StrategyFactory = {
  name: "reversal",
  describe:
    "Long the third that fell most over the last bars and short the third that rose most, each move measured in its own volatility.",
  grid: gridFrom({
    lookback: [2, 4, 8, 24],
    every: [4, 8],
    volatilityWindow: [168],
  }),
  create(params): Strategy {
    const lookback = count(params, "lookback");
    const window = count(params, "volatilityWindow", 2);
    return {
      name: "reversal",
      params,
      warmup: Math.max(lookback, window) + 1,
      decide: paced(count(params, "every"), (view) => {
        const sizes = volatilities(view, window);
        const scores = new Map<string, number>();
        for (const [symbol, volatility] of sizes) {
          const change = Math.log(
            view.close(symbol) / view.close(symbol, lookback),
          );
          if (Number.isFinite(change)) scores.set(symbol, -change / volatility);
        }
        return longShort(scores, sizes);
      }),
    };
  },
};

const fundingCarry: StrategyFactory = {
  name: "funding-carry",
  describe:
    "Short the third whose longs paid the most funding of late and long the third whose longs paid the least.",
  grid: gridFrom({
    halfLife: [8, 24, 72, 168],
    every: [8, 24],
    volatilityWindow: [168],
  }),
  create(params): Strategy {
    const halfLife = param(params, "halfLife");
    if (!(halfLife > 0)) {
      throw new GauntletError("invalid-config", "halfLife is above 0");
    }
    const keep = 0.5 ** (1 / halfLife);
    const window = count(params, "volatilityWindow", 2);
    const every = count(params, "every");
    // The view has the last rate only, so the average is built up bar by bar,
    // and the first decision waits for three half-lives of it.
    const averages = new Map<string, number>();
    const wait = Math.ceil(3 * halfLife);
    let seen = 0;
    const choose = paced(every, (view) => {
      const scores = new Map<string, number>();
      for (const symbol of view.symbols) {
        const average = averages.get(symbol);
        if (average !== undefined) scores.set(symbol, -average);
      }
      return longShort(scores, volatilities(view, window));
    });
    return {
      name: "funding-carry",
      params,
      warmup: window + 1,
      decide(view) {
        for (const symbol of view.symbols) {
          const rate = view.funding(symbol);
          if (rate === undefined) continue;
          const before = averages.get(symbol) ?? rate;
          averages.set(symbol, keep * before + (1 - keep) * rate);
        }
        seen += 1;
        return seen < wait ? new Map() : choose(view);
      },
    };
  },
};

export const STRATEGIES: readonly StrategyFactory[] = [
  timeSeriesMomentum,
  crossSectionalMomentum,
  shortTermReversal,
  fundingCarry,
  rankerFactory,
];

export function findStrategy(
  name: string,
  known: readonly StrategySource[] = STRATEGIES,
): StrategySource {
  const found = known.find((item) => item.name === name);
  if (!found) {
    throw new GauntletError(
      "not-found",
      `no strategy ${name}. There are ${known.map((item) => item.name).join(", ")}`,
    );
  }
  return found;
}
