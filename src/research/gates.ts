import { decoders as d } from "../base/decode.ts";
import { GauntletError, messageOf } from "../base/errors.ts";
import type { Prng } from "../base/prng.ts";
import {
  backtestOverfitting,
  correlation,
  deflatedSharpe,
  hansenSpa,
  type Matrix,
  median,
  quantile,
} from "../stats/index.ts";
import { type Backtest, scaleCosts } from "./backtest.ts";
import { selectionPaths } from "./crossval.ts";
import type { LeakageReport } from "./leakage.ts";
import {
  annualSharpe,
  blockReturns,
  dependentSharpeStats,
  expectedShortfall,
  maxDrawdown,
  sumOf,
} from "./metrics.ts";
import { contiguousGroups } from "./splits.ts";
import type { CostModel, GateVerdict } from "./types.ts";

const share = d.number({ min: 0, max: 1 });
const above = d.number({ min: 0 });

function withDefaults<T extends Record<string, number | string>>(
  defaults: T,
  ranges: { readonly [K in keyof T]?: ReturnType<typeof d.number> },
) {
  const fields = Object.fromEntries(
    Object.entries(defaults).map(([name, value]) => [
      name,
      d.withDefault<number | string>(
        typeof value === "string"
          ? d.string({ min: 1 })
          : (ranges[name] ?? above),
        value,
      ),
    ]),
  );
  return d.withDefault(
    d.map(d.object(fields), (given) => ({ ...defaults, ...given }) as T),
    defaults,
  );
}

// Every threshold there is. A study file can change them, and what was
// required is written into each verdict, so a bundle that passed under
// lenient gates says so.
export type GateConfig = {
  // Bars that were traded out of the training part, and trades in them.
  readonly observations: { readonly bars: number; readonly trades: number };
  readonly leakage: { readonly cuts: number };
  // The lowest costs a study may assume. The fee is the base rate of
  // Hyperliquid for taking liquidity.
  readonly costs: {
    readonly takerFee: number;
    readonly halfSpread: number;
    readonly impact: number;
  };
  readonly stress: {
    readonly costFactor: number;
    readonly extraDelay: number;
    readonly sharpe: number;
  };
  // Share of the chosen Sharpe ratio that the median neighbour keeps.
  readonly plateau: { readonly keeps: number };
  readonly deflated: { readonly probability: number };
  readonly overfitting: {
    readonly blocks: number;
    readonly probability: number;
  };
  readonly snooping: { readonly pValue: number; readonly resamples: number };
  readonly periods: {
    readonly count: number;
    readonly positive: number;
    readonly paths: number;
  };
  readonly symbols: { readonly positive: number };
  // Share of the Sharpe ratio that is left with every symbol of the dataset.
  readonly universe: { readonly keeps: number };
  readonly capacity: {
    readonly multiple: number;
    readonly participation: number;
  };
  readonly tail: {
    readonly drawdown: number;
    readonly dailyShortfall: number;
  };
  readonly market: { readonly symbol: string; readonly correlation: number };
  readonly holdout: { readonly bars: number; readonly keeps: number };
};

export const DEFAULT_GATES: GateConfig = {
  observations: { bars: 2000, trades: 100 },
  leakage: { cuts: 8 },
  costs: { takerFee: 0.00045, halfSpread: 0.0001, impact: 0.001 },
  stress: { costFactor: 2, extraDelay: 1, sharpe: 0 },
  plateau: { keeps: 0.5 },
  deflated: { probability: 0.95 },
  overfitting: { blocks: 12, probability: 0.2 },
  snooping: { pValue: 0.05, resamples: 1000 },
  periods: { count: 4, positive: 0.5, paths: 0.8 },
  symbols: { positive: 0.5 },
  universe: { keeps: 0.5 },
  capacity: { multiple: 5, participation: 0.05 },
  tail: { drawdown: 0.3, dailyShortfall: 0.06 },
  market: { symbol: "BTC", correlation: 0.6 },
  holdout: { bars: 500, keeps: 0.25 },
};

const count = (least: number, most: number) =>
  d.integer({ min: least, max: most });

export const gateDecoder = d.object({
  observations: withDefaults(DEFAULT_GATES.observations, {}),
  leakage: withDefaults(DEFAULT_GATES.leakage, { cuts: count(1, 1000) }),
  costs: withDefaults(DEFAULT_GATES.costs, {}),
  stress: withDefaults(DEFAULT_GATES.stress, {
    costFactor: d.number({ min: 1 }),
    extraDelay: count(0, 100),
    sharpe: d.number(),
  }),
  plateau: withDefaults(DEFAULT_GATES.plateau, { keeps: share }),
  deflated: withDefaults(DEFAULT_GATES.deflated, { probability: share }),
  overfitting: withDefaults(DEFAULT_GATES.overfitting, {
    blocks: count(2, 20),
    probability: share,
  }),
  snooping: withDefaults(DEFAULT_GATES.snooping, {
    pValue: share,
    resamples: count(100, 100_000),
  }),
  periods: withDefaults(DEFAULT_GATES.periods, {
    count: count(2, 100),
    positive: share,
    paths: share,
  }),
  symbols: withDefaults(DEFAULT_GATES.symbols, { positive: share }),
  universe: withDefaults(DEFAULT_GATES.universe, { keeps: share }),
  capacity: withDefaults(DEFAULT_GATES.capacity, {
    multiple: d.number({ min: 1 }),
    participation: share,
  }),
  tail: withDefaults(DEFAULT_GATES.tail, {}),
  market: withDefaults(DEFAULT_GATES.market, { correlation: share }),
  holdout: withDefaults(DEFAULT_GATES.holdout, { keeps: share }),
});

export type Variation = {
  readonly costs?: CostModel;
  readonly extraDelay?: number;
  readonly capitalFactor?: number;
};

// The chosen configuration of one strategy and everything the gates may ask
// about it. All of it is about the research part of the data. The holdout is
// judged apart, and only once the rest has passed.
export type Candidate = {
  readonly result: Backtest;
  readonly costs: CostModel;
  // The same targets under other conditions.
  rerun(variation: Variation): Backtest;
  leakage(cuts: number): LeakageReport;
  // Sharpe ratios of the grid neighbours.
  readonly neighbours: readonly number[];
  // Net returns by configuration: of this strategy, and of every strategy of
  // the study.
  readonly family: Matrix;
  readonly everything: Matrix;
  readonly strategies: number;
  // From the ledger: this study and every one before it.
  readonly trials: number;
  readonly purgeBars: number;
  // Sharpe ratio when every symbol of the dataset is traded, dead ones
  // included. Undefined when that is what the study does anyway.
  wholeUniverse(): number | undefined;
  // Close to close returns of a symbol of the dataset over the same bars.
  market(symbol: string): Float64Array;
  readonly prng: Prng;
};

type Judgement = {
  readonly passed: boolean;
  readonly observed: number | string;
  readonly required: string;
  readonly why: string;
};

export type Gate = {
  readonly id: string;
  // The way a backtest lies that this gate is for.
  readonly catches: string;
  judge(candidate: Candidate, config: GateConfig): Judgement;
};

const sharpeOf = (result: Backtest): number =>
  annualSharpe(result.returns, result.barsPerYear);

function show(value: number, digits = 2): string {
  return Number.isFinite(value) ? value.toFixed(digits) : String(value);
}

function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

export const GATES: readonly Gate[] = [
  {
    id: "observations",
    catches: "a ratio from a handful of bars or trades",
    judge({ result }, { observations: { bars, trades } }) {
      const seen = result.returns.length;
      return {
        passed: seen >= bars && result.trades >= trades,
        observed: `${seen} bars, ${result.trades} trades`,
        required: `at least ${bars} bars and ${trades} trades`,
        why: "With few observations every ratio is wide enough to hold zero and a fortune.",
      };
    },
  },
  {
    id: "leakage",
    catches:
      "look-ahead in a feature, a fit, a normalisation, or a column computed beforehand",
    judge(candidate, { leakage: { cuts } }) {
      const report = candidate.leakage(cuts);
      const [first] = report.leaks;
      return {
        passed: report.clean,
        observed: `${report.leaks.length} runs differ`,
        required: `the same decisions with the future altered after ${cuts} bars`,
        why: !first
          ? `${report.compared} decisions came out the same on histories that share only the past.`
          : first.alteration === "none"
            ? "Two runs on the same data decide differently, so nothing about this strategy can be repeated."
            : first.error !== undefined
              ? `Without the data after bar ${first.cut} the strategy fails: ${first.error}`
              : `At bar ${first.bar} it held ${show(first.before, 4)} of ${first.symbol}, and ${show(first.after, 4)} when only data after bar ${first.cut} was altered.`,
      };
    },
  },
  {
    id: "costs",
    catches: "a study that assumes it trades for less than anyone can",
    judge({ costs }, { costs: floor }) {
      const low = (["takerFee", "halfSpread", "impact"] as const).filter(
        (name) => costs[name] < floor[name],
      );
      const missing = [...low, ...(costs.funding ? [] : ["funding"])];
      return {
        passed: missing.length === 0,
        observed: `fee ${costs.takerFee}, half spread ${costs.halfSpread}, impact ${costs.impact}, funding ${costs.funding ? "paid" : "ignored"}`,
        required: `fee ${floor.takerFee}, half spread ${floor.halfSpread}, impact ${floor.impact}, or more, and funding paid`,
        why:
          missing.length === 0
            ? "The assumed costs are ones a small taker gets."
            : `Too low or left out: ${missing.join(", ")}.`,
      };
    },
  },
  {
    id: "net-positive",
    catches: "an edge that is smaller than what it costs to trade",
    judge({ result }) {
      const net = sharpeOf(result);
      return {
        passed: net > 0,
        observed: net,
        required: "a yearly Sharpe ratio above 0 after costs",
        why: `Before costs it made ${percent(sumOf(result.gross))} of equity, and costs with funding took ${percent(sumOf(result.costs))}.`,
      };
    },
  },
  {
    id: "stress",
    catches: "a result that needs perfect execution",
    judge(candidate, { stress: { costFactor, extraDelay, sharpe } }) {
      const observed = sharpeOf(
        candidate.rerun({
          costs: scaleCosts(candidate.costs, costFactor),
          extraDelay,
        }),
      );
      return {
        passed: observed > sharpe,
        observed,
        required: `a Sharpe ratio above ${sharpe} with ${costFactor} times the costs and ${extraDelay} more bar of delay`,
        why: `It was ${show(sharpeOf(candidate.result))} under the assumed costs.`,
      };
    },
  },
  {
    id: "plateau",
    catches: "a parameter that works at one value and not beside it",
    judge({ result, neighbours }, { plateau: { keeps } }) {
      if (neighbours.length === 0) {
        throw new GauntletError(
          "invalid-argument",
          "the configuration has no neighbours in its grid",
        );
      }
      const own = sharpeOf(result);
      const middle = median(neighbours);
      return {
        passed: own > 0 && middle >= keeps * own,
        observed: middle,
        required: `a Sharpe ratio above 0, and ${percent(keeps)} of it or more for the median neighbour`,
        why: `The chosen one has ${show(own)}, and its ${neighbours.length} neighbours run from ${show(Math.min(...neighbours))} to ${show(Math.max(...neighbours))}.`,
      };
    },
  },
  {
    id: "deflated-sharpe",
    catches: "the best of many tries, in this study and in the ones before it",
    judge({ result, trials }, { deflated: { probability } }) {
      const stats = dependentSharpeStats(result.returns);
      // The published recipe takes the variance of the ratios of all trials.
      // Trials that lose to costs, or many copies of one, then move the bar up
      // or down for reasons that have nothing to do with luck. A worthless
      // trial has a ratio of variance 1 / n, and with that the bar depends on
      // the count alone and is never too low, however alike the trials are.
      const found = deflatedSharpe(stats, trials, 1 / stats.n);
      return {
        passed: found.probability >= probability,
        observed: found.probability,
        required: `a probability of ${probability} or more that the Sharpe ratio is above what luck gives`,
        why: `The best of ${trials} worthless trials is expected to show ${show(found.threshold * Math.sqrt(result.barsPerYear))}, and this one shows ${show(sharpeOf(result))} over ${stats.n} independent bars.`,
      };
    },
  },
  {
    id: "overfitting",
    catches: "a way of choosing that picks winners of the past only",
    judge({ everything }, { overfitting: { blocks, probability } }) {
      const found = backtestOverfitting(everything, blocks);
      return {
        passed: found.probability <= probability,
        observed: found.probability,
        required: `a probability of backtest overfitting of ${probability} or less`,
        why: `In ${percent(found.probability)} of ${found.splits} splits the best of ${everything.columns} configurations on one half was in the lower half on the other.`,
      };
    },
  },
  {
    id: "snooping",
    catches: "a grid searched until something beat doing nothing",
    judge({ family, strategies, prng }, { snooping: { pValue, resamples } }) {
      const found = hansenSpa(family, { prng: prng.fork("spa"), resamples });
      const adjusted = Math.min(1, found.pValue * strategies);
      return {
        passed: adjusted <= pValue,
        observed: adjusted,
        required: `a p-value of ${pValue} or less`,
        why: `Hansen's test over the ${family.columns} configurations of the strategy against holding cash, times the ${strategies} strategies of the study.`,
      };
    },
  },
  {
    id: "periods",
    catches: "one lucky stretch",
    judge(
      { result, family, purgeBars },
      { periods: { count: parts, positive, paths } },
    ) {
      const sums = contiguousGroups(result.returns.length, parts).map(
        ({ from, to }) => sumOf(result.returns.subarray(from, to)),
      );
      const good = sums.filter((sum) => sum > 0).length / parts;
      const rest = sums.reduce((a, b) => a + b, 0) - Math.max(...sums);
      const { sharpes } = selectionPaths(family, {
        groups: 6,
        testGroups: 2,
        purge: purgeBars,
        barsPerYear: result.barsPerYear,
      });
      const goodPaths =
        sharpes.filter((sharpe) => sharpe > 0).length / sharpes.length;
      return {
        passed: good >= positive && rest > 0 && goodPaths >= paths,
        observed: `${percent(good)} of periods and ${percent(goodPaths)} of paths positive, ${percent(rest)} without the best period`,
        required: `${percent(positive)} of ${parts} periods, ${percent(paths)} of the cross-validation paths, and a profit without the best period`,
        why: `By period: ${sums.map(percent).join(", ")}. Choosing again on purged training parts gave Sharpe ratios from ${show(Math.min(...sharpes))} to ${show(Math.max(...sharpes))}.`,
      };
    },
  },
  {
    id: "symbols",
    catches: "one coin that made all the money",
    judge({ result }, { symbols: { positive } }) {
      const width = result.symbols.length;
      if (width < 2) {
        throw new GauntletError(
          "invalid-argument",
          "one symbol says nothing about others",
        );
      }
      const sums = new Float64Array(width);
      result.contributions.forEach((value, at) => {
        sums[at % width] = (sums[at % width] as number) + value;
      });
      const traded = sums.filter((sum) => sum !== 0);
      const good =
        traded.filter((sum) => sum > 0).length / Math.max(1, traded.length);
      const best = Math.max(...sums);
      const rest = sumOf(sums) - best;
      return {
        passed: good >= positive && rest > 0,
        observed: `${percent(good)} of symbols positive, ${percent(rest)} without the best one`,
        required: `${percent(positive)} of the symbols, and a profit without the best one`,
        why: `${result.symbols[sums.indexOf(best)]} brought in ${percent(best)} of ${percent(sumOf(sums))}.`,
      };
    },
  },
  {
    id: "universe",
    catches: "symbols picked because they are still there",
    judge(candidate, { universe: { keeps } }) {
      const own = sharpeOf(candidate.result);
      const all = candidate.wholeUniverse();
      if (all === undefined) {
        return {
          passed: true,
          observed: "every symbol of the dataset",
          required: "a universe that was not picked by hand",
          why: "What the dataset itself leaves out cannot be seen from inside it.",
        };
      }
      return {
        passed: own > 0 && all >= keeps * own,
        observed: all,
        required: `a Sharpe ratio of ${show(keeps * own)} or more on every symbol of the dataset`,
        why: `On the symbols the study lists it has ${show(own)}.`,
      };
    },
  },
  {
    id: "capacity",
    catches: "profits on volume that is not there",
    judge(candidate, { capacity: { multiple, participation } }) {
      const { result } = candidate;
      if (result.participation.length === 0) {
        throw new GauntletError("invalid-argument", "it never traded");
      }
      const usual = quantile(result.participation, 0.99);
      const larger = sharpeOf(candidate.rerun({ capitalFactor: multiple }));
      return {
        passed: usual <= participation && larger > 0,
        observed: `${percent(usual)} of a bar's volume, Sharpe ratio ${show(larger)} at ${multiple} times the size`,
        required: `${percent(participation)} or less in 99 of 100 trades, and a profit at ${multiple} times the size`,
        why: "The size of the study is the least it has to carry.",
      };
    },
  },
  {
    id: "tail",
    catches: "steady gains paid for with a rare large loss",
    judge({ result }, { tail: { drawdown, dailyShortfall } }) {
      const perDay = Math.max(1, Math.round(result.barsPerYear / 365));
      const fall = maxDrawdown(result.returns);
      const loss = expectedShortfall(
        blockReturns(result.returns, perDay),
        0.01,
      );
      return {
        passed: !result.ruined && fall <= drawdown && loss <= dailyShortfall,
        observed: `drawdown ${percent(fall)}, worst days ${percent(loss)}`,
        required: `a drawdown of ${percent(drawdown)} or less, and ${percent(dailyShortfall)} or less lost on the worst hundredth of days`,
        why: "A risk limit would have ended the strategy before the backtest did.",
      };
    },
  },
  {
    id: "market",
    catches: "a long position in Bitcoin under another name",
    judge(candidate, { market: { symbol, correlation: most } }) {
      const { returns } = candidate.result;
      const found = correlation(returns, candidate.market(symbol));
      return {
        passed: Math.abs(found) <= most,
        observed: found,
        required: `a correlation with holding ${symbol} between ${-most} and ${most}`,
        why: "What moves with the market can be had for the price of one trade.",
      };
    },
  },
];

// Runs every gate, also after one has failed, so the list says all that is
// wrong. A gate that cannot be computed is a failure: nobody knows what it
// would have said.
export function judge(candidate: Candidate, config: GateConfig): GateVerdict[] {
  return GATES.map((gate) => {
    let found: Judgement;
    try {
      found = gate.judge(candidate, config);
    } catch (error) {
      found = {
        passed: false,
        observed: "could not be computed",
        required: "a gate that can be computed",
        why: messageOf(error),
      };
    }
    if (
      typeof found.observed === "number" &&
      !Number.isFinite(found.observed)
    ) {
      found = { ...found, passed: false, observed: String(found.observed) };
    }
    return { gate: gate.id, ...found };
  });
}

export type HoldoutResult = {
  readonly returns: Float64Array;
  readonly barsPerYear: number;
  // Which look at this holdout it was, from 1.
  readonly opening: number;
};

export function judgeHoldout(
  research: Backtest,
  holdout: HoldoutResult | undefined,
  { holdout: { bars, keeps } }: GateConfig,
): GateVerdict {
  const own = sharpeOf(research);
  const required = `a Sharpe ratio of ${show(Math.max(0, keeps * own))} or more over at least ${bars} bars nobody has looked at`;
  if (!holdout) {
    return {
      gate: "holdout",
      passed: false,
      observed: "not opened",
      required,
      why: "Another gate had already failed, so the holdout stays locked for a study that needs it.",
    };
  }
  const sharpe = annualSharpe(holdout.returns, holdout.barsPerYear);
  const { opening } = holdout;
  return {
    gate: "holdout",
    passed:
      opening === 1 &&
      holdout.returns.length >= bars &&
      sharpe > 0 &&
      sharpe >= keeps * own,
    observed: sharpe,
    required,
    why:
      opening === 1
        ? `It has ${holdout.returns.length} bars and was opened for the first time.`
        : `This was opening number ${opening}. After the first one it is data like any other.`,
  };
}
