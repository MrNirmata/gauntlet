import { GauntletError } from "../base/errors.ts";
import { memoryJournal } from "../journal/index.ts";
import { HOUR_MS, type Process, synthesize } from "../market/index.ts";
import {
  clopperPearson,
  median,
  probabilisticSharpe,
  sharpeStats,
} from "../stats/index.ts";
import type { Backtest } from "./backtest.ts";
import type { StrategySource } from "./decide.ts";
import { DEFAULT_GATES, GATES } from "./gates.ts";
import { readSpec, type StudySpec } from "./spec.ts";
import { runStudy } from "./study.ts";
import { trialLedger } from "./trials.ts";
import type { MarketData } from "./types.ts";

// A market whose truth is known, and a study of it. What the pipeline says
// about many of them, one for each seed, says what its word is worth.
export type Scenario = {
  readonly name: string;
  readonly describe: string;
  // Whether anything in it deserves to pass.
  readonly edge: boolean;
  data(seed: number): MarketData;
  spec(seed: number): StudySpec;
  readonly sources?: readonly StrategySource[];
};

// What one study of one market came to, by strategy.
export type SeedOutcome = {
  readonly seed: number;
  readonly candidates: readonly {
    readonly strategy: string;
    readonly passed: boolean;
    readonly sharpe: number;
    // The ratio is above zero at 95% when nobody asks how many were tried:
    // what a backtest alone would have sold.
    readonly tempting: boolean;
    // Without the holdout when that was never opened: it did not fail
    // anything.
    readonly failed: readonly string[];
  }[];
};

export type GateCount = {
  readonly gate: string;
  // Candidates that this gate failed, and those that no other gate failed.
  readonly failed: number;
  readonly alone: number;
};

export type Calibration = {
  readonly scenario: string;
  readonly edge: boolean;
  readonly studies: number;
  // Studies in which at least one strategy passed every gate.
  readonly passed: number;
  readonly rate: number;
  // Clopper and Pearson, 95%.
  readonly low: number;
  readonly high: number;
  // Studies with at least one tempting strategy.
  readonly tempting: number;
  readonly candidates: number;
  readonly candidatesPassed: number;
  // Of the best strategy of each study, after costs.
  readonly medianSharpe: number;
  readonly gates: readonly GateCount[];
};

export type Size = {
  readonly bars: number;
  readonly symbols: number;
};

// Almost two years of four-hour bars.
export const FULL_SIZE: Size = { bars: 4000, symbols: 6 };

const SYMBOLS = ["BTC", "ETH", "SOL", "XRP", "HYPE", "DOGE", "NEAR", "ZEC"];
const INTERVAL_MS = 4 * HOUR_MS;
const FIRST_TRAINING = 200;
const PURGE = 20;
const HOLDOUT_SHARE = 0.2;

export type SpecChanges = {
  readonly strategies?: readonly unknown[];
  readonly universe?: unknown;
  readonly costs?: Readonly<Record<string, unknown>>;
  readonly execution?: Readonly<Record<string, unknown>>;
  readonly gates?: Readonly<Record<string, unknown>>;
};

const SLOW_STRATEGIES = [
  {
    name: "ts-momentum",
    grid: {
      lookback: [21, 42, 84],
      volatilityWindow: [42, 84],
      every: [6],
      target: [0.004],
    },
  },
  {
    name: "xs-momentum",
    grid: {
      lookback: [21, 42, 84],
      skip: [0, 3],
      every: [6],
      volatilityWindow: [84],
    },
  },
  {
    name: "reversal",
    grid: { lookback: [2, 6, 12], every: [6, 12], volatilityWindow: [84] },
  },
  {
    name: "funding-carry",
    grid: { halfLife: [6, 18, 42], every: [6, 12], volatilityWindow: [84] },
  },
];

// The slow strategies with grids that fit bars of four hours. Thresholds are
// the defaults. The number of bars that is required shrinks with a market
// that is made small to be quick, or the first gate would reject it for its
// size and the rest would go untested. Fewer resamples only make a p-value
// less grainy.
export function calibrationSpec(
  seed: number,
  size: Size = FULL_SIZE,
  changes: SpecChanges = {},
): StudySpec {
  const tested =
    Math.floor(size.bars * (1 - HOLDOUT_SHARE)) - FIRST_TRAINING - PURGE;
  return readSpec({
    name: "calibration",
    dataset: "synthetic",
    ledger: "memory",
    universe: changes.universe ?? "all",
    strategies: changes.strategies ?? SLOW_STRATEGIES,
    splits: {
      mode: "anchored",
      trainBars: FIRST_TRAINING,
      testBars: 1000,
      purgeBars: PURGE,
      holdoutShare: HOLDOUT_SHARE,
    },
    costs: {
      takerFee: 0.00045,
      makerFee: 0.00015,
      halfSpread: 0.0002,
      impact: 0.01,
      funding: true,
      ...changes.costs,
    },
    execution: { capital: 10_000, ...changes.execution },
    gates: {
      observations: {
        bars: Math.min(DEFAULT_GATES.observations.bars, tested),
        trades: DEFAULT_GATES.observations.trades,
      },
      holdout: {
        bars: Math.min(
          DEFAULT_GATES.holdout.bars,
          Math.floor(size.bars * HOLDOUT_SHARE),
        ),
        keeps: DEFAULT_GATES.holdout.keeps,
      },
      snooping: { resamples: 400 },
      ...changes.gates,
    },
    seed,
  });
}

export function syntheticMarket(
  process: Process,
  seed: number,
  size: Size = FULL_SIZE,
  correlation = 0,
): MarketData {
  return synthesize({
    process,
    seed,
    symbols: SYMBOLS.slice(0, size.symbols),
    bars: size.bars,
    intervalMs: INTERVAL_MS,
    correlation,
  }).dataset;
}

const NOISE: Process = {
  kind: "noise",
  volatility: 0.8,
  alpha: 0.08,
  beta: 0.9,
  degrees: 5,
};

export function noiseScenario(correlation = 0.5, size = FULL_SIZE): Scenario {
  return {
    name: `noise-${correlation}`,
    describe: `No return can be forecast. Volatility clusters, tails are fat, and the symbols have a correlation of ${correlation}.`,
    edge: false,
    data: (seed) => syntheticMarket(NOISE, seed, size, correlation),
    spec: (seed) => calibrationSpec(seed, size),
  };
}

// The trees and the ridge get a longer first training part, as a model
// needs.
export function noiseForModels(size = FULL_SIZE): Scenario {
  return {
    ...noiseScenario(0.5, size),
    name: "noise-models",
    describe:
      "The same noise for the strategy that fits a model again in each fold.",
    spec: (seed) => {
      const spec = calibrationSpec(seed, size, {
        strategies: [
          { name: "ml-ranker", grid: { horizon: [6, 12], model: [0, 1] } },
        ],
      });
      return { ...spec, splits: { ...spec.splits, trainBars: 1000 } };
    },
  };
}

// The drift of a bull market is a return nobody forecast.
export function driftScenario(drift = 1, size = FULL_SIZE): Scenario {
  return {
    name: `drift-${drift}`,
    describe: `Every symbol drifts up by ${drift * 100}% a year and nothing else can be forecast.`,
    edge: false,
    data: (seed) =>
      syntheticMarket({ kind: "gbm", drift, volatility: 0.8 }, seed, size, 0.7),
    spec: (seed) => calibrationSpec(seed, size),
  };
}

// `sharpe` is the yearly ratio per symbol, before costs, of holding the right
// sign at every bar. Six independent symbols together have the square root
// of six times that.
export function momentumScenario(sharpe: number, size = FULL_SIZE): Scenario {
  return {
    name: `momentum-${sharpe}`,
    describe: `Each symbol leans toward the sign of its last 42 bars, with a yearly Sharpe ratio of ${sharpe} before costs.`,
    edge: true,
    data: (seed) =>
      syntheticMarket(
        { kind: "momentum", volatility: 0.8, lookback: 42, sharpe },
        seed,
        size,
      ),
    spec: (seed) => calibrationSpec(seed, size),
  };
}

export const SCENARIOS: readonly Scenario[] = [
  noiseScenario(0),
  noiseScenario(0.5),
  noiseForModels(),
  driftScenario(),
  momentumScenario(0.5),
  momentumScenario(1),
  momentumScenario(1.5),
  momentumScenario(2),
  momentumScenario(3),
];

const MAX_SEEDS = 100_000;

export async function studySeed(
  scenario: Scenario,
  seed: number,
  signal?: AbortSignal,
): Promise<SeedOutcome> {
  // A ledger of its own for each seed: every market is another world.
  const { bundles, chosen } = await runStudy({
    spec: scenario.spec(seed),
    data: scenario.data(seed),
    ledger: trialLedger(memoryJournal({ id: "calibration" })),
    ...(scenario.sources ? { sources: scenario.sources } : {}),
    ...(signal ? { signal } : {}),
  });
  return {
    seed,
    candidates: bundles.map(({ strategy, passed, gates, metrics }, index) => ({
      strategy,
      passed,
      sharpe: metrics.sharpe as number,
      tempting: looksGood((chosen[index] as Backtest).returns),
      failed: gates
        .filter(
          (verdict) =>
            !verdict.passed &&
            !(verdict.gate === "holdout" && metrics.holdoutOpening === 0),
        )
        .map((verdict) => verdict.gate),
    })),
  };
}

function looksGood(returns: Float64Array): boolean {
  return (
    returns.some((value) => value !== 0) &&
    probabilisticSharpe(sharpeStats(returns)) >= 0.95
  );
}

export function summarizeSeeds(
  { name, edge }: Pick<Scenario, "name" | "edge">,
  outcomes: readonly SeedOutcome[],
): Calibration {
  const studies = outcomes.length;
  const candidates = outcomes.flatMap((outcome) => outcome.candidates);
  const count = (test: (item: (typeof candidates)[number]) => boolean) =>
    outcomes.filter((outcome) => outcome.candidates.some(test)).length;
  const passed = count((item) => item.passed);
  const { low, high } = clopperPearson({ successes: passed, trials: studies });
  return {
    scenario: name,
    edge,
    studies,
    passed,
    rate: passed / studies,
    low,
    high,
    tempting: count((item) => item.tempting),
    candidates: candidates.length,
    candidatesPassed: candidates.filter((item) => item.passed).length,
    medianSharpe: median(
      outcomes.map((outcome) =>
        Math.max(...outcome.candidates.map((item) => item.sharpe)),
      ),
    ),
    gates: [...GATES.map((gate) => gate.id), "holdout"].map((gate) => ({
      gate,
      failed: candidates.filter((item) => item.failed.includes(gate)).length,
      alone: candidates.filter(
        (item) => item.failed.length === 1 && item.failed[0] === gate,
      ).length,
    })),
  };
}

export async function calibrate(
  scenario: Scenario,
  options: { readonly seeds: number; readonly signal?: AbortSignal },
): Promise<Calibration> {
  const { seeds, signal } = options;
  if (!Number.isInteger(seeds) || seeds < 1 || seeds > MAX_SEEDS) {
    throw new GauntletError(
      "invalid-argument",
      `the number of seeds is from 1 to ${MAX_SEEDS}`,
    );
  }
  const outcomes: SeedOutcome[] = [];
  for (let seed = 1; seed <= seeds; seed += 1) {
    outcomes.push(await studySeed(scenario, seed, signal));
  }
  return summarizeSeeds(scenario, outcomes);
}
