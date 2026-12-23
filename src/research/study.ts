import { GauntletError } from "../base/errors.ts";
import { canonicalJson, digest } from "../base/json.ts";
import { Prng } from "../base/prng.ts";
import type { DatasetManifest } from "../market/index.ts";
import { Matrix } from "../stats/index.ts";
import { type Backtest, backtest } from "./backtest.ts";
import {
  closeTime,
  datasetDigest,
  type Grid,
  gridOf,
  knownAt,
} from "./data.ts";
import {
  decideTargets,
  type StrategySource,
  type TargetTable,
} from "./decide.ts";
import { compareForecasts, type ForecastRow } from "./forecasts.ts";
import {
  type Candidate,
  type HoldoutResult,
  judge,
  judgeHoldout,
  type Variation,
} from "./gates.ts";
import { type LeakageReport, strategyLeakage } from "./leakage.ts";
import { annualSharpe, maxDrawdown, sumOf } from "./metrics.ts";
import { neighbours, withAxes } from "./parameters.ts";
import { type StudySpec, settingDigest, specDigest } from "./spec.ts";
import { type Fold, walkForward } from "./splits.ts";
import { findStrategy, STRATEGIES } from "./strategies.ts";
import type { TrialLedger } from "./trials.ts";
import type {
  EvidenceBundle,
  GateVerdict,
  MarketData,
  StrategyParams,
} from "./types.ts";
import { chooseUniverse, isPicked } from "./universe.ts";

export type TrialRow = {
  readonly strategy: string;
  readonly params: StrategyParams;
  readonly sharpe: number;
  // Before costs.
  readonly grossSharpe: number;
  readonly trades: number;
  readonly turnover: number;
  readonly chosen: boolean;
};

export type StudyWindow = {
  // Bars. Trading in the research part starts after the first training part.
  readonly tested: number;
  readonly holdout: number;
  readonly end: number;
  // The times those bars open.
  readonly testedAt: number;
  readonly holdoutAt: number;
  readonly endAt: number;
};

export type StudyResult = {
  readonly spec: StudySpec;
  readonly window: StudyWindow;
  readonly symbols: readonly string[];
  readonly bundles: readonly EvidenceBundle[];
  readonly trials: readonly TrialRow[];
  // The chosen configuration of each strategy, in the order of the bundles.
  readonly chosen: readonly Backtest[];
  readonly forecasts: readonly ForecastRow[];
};

export type StudyOptions = {
  readonly spec: StudySpec;
  readonly data: MarketData;
  readonly ledger: TrialLedger;
  readonly sources?: readonly StrategySource[];
  readonly signal?: AbortSignal;
};

type Setup = {
  readonly source: StrategySource;
  readonly grid: Grid;
  readonly folds: readonly Fold[];
  readonly from: number;
};

type Attempt = {
  readonly params: StrategyParams;
  readonly targets: TargetTable;
  readonly result: Backtest;
};

// The data up to the holdout, and the only way to the rest. Opening it goes
// through the ledger first, so there is no look that is not on record.
class Holdout {
  readonly research: MarketData;
  readonly #data: MarketData;

  constructor(data: MarketData, until: number) {
    this.research = knownAt(data, until);
    this.#data = data;
  }

  async open(
    ledger: TrialLedger,
    look: Parameters<TrialLedger["openHoldout"]>[0],
  ): Promise<{ readonly data: MarketData; readonly opening: number }> {
    const opening = await ledger.openHoldout(look);
    return { data: this.#data, opening };
  }
}

function windowOf(grid: Grid, spec: StudySpec): StudyWindow {
  const { trainBars, purgeBars, holdoutShare } = spec.splits;
  const end = grid.length;
  const holdout = Math.floor(end * (1 - holdoutShare));
  const tested = trainBars + purgeBars;
  if (tested + 2 > holdout) {
    throw new GauntletError(
      "invalid-config",
      `of ${end} bars, ${tested} go into the first training part and ${end - holdout} into the holdout, and nothing is left to test on`,
    );
  }
  return {
    tested,
    holdout,
    end,
    testedAt: grid.t[tested] as number,
    holdoutAt: grid.t[holdout] as number,
    endAt: closeTime(grid, end - 1),
  };
}

function foldsFor(spec: StudySpec, length: number): Fold[] {
  const { mode, trainBars, testBars, purgeBars } = spec.splits;
  return walkForward({ length, mode, trainBars, testBars, purgeBars });
}

function attempt(
  setup: Setup,
  params: StrategyParams,
  spec: StudySpec,
): Attempt {
  const { source, grid, folds, from } = setup;
  const targets = decideTargets({
    source,
    params,
    grid,
    folds,
    from,
    to: grid.length,
  });
  const label = { strategy: source.name, params };
  return {
    params,
    targets,
    result: backtest(grid, targets, spec.costs, spec.execution, label),
  };
}

const sharpeOf = (result: Backtest): number =>
  annualSharpe(result.returns, result.barsPerYear);

function returnsMatrix(attempts: readonly Attempt[]): Matrix {
  return Matrix.fromColumns(attempts.map((item) => item.result.returns));
}

type Plan = {
  readonly data: MarketData;
  readonly window: StudyWindow;
  readonly holdout: Holdout;
  readonly setups: readonly Setup[];
};

function planStudy(options: Omit<StudyOptions, "ledger">): Plan {
  const { spec } = options;
  const { trainBars, purgeBars } = spec.splits;
  const data = chooseUniverse(
    options.data,
    spec.universe,
    trainBars + purgeBars,
  );
  // One clock for the whole dataset, also when the symbols that were chosen
  // start late or end early.
  const whole = gridOf(options.data);
  const window = windowOf(whole, spec);
  const holdout = new Holdout(data, window.holdoutAt);
  const grid = gridOf(holdout.research);
  if (grid.t[0] !== whole.t[0] || grid.length !== window.holdout) {
    throw new GauntletError(
      "invalid-config",
      "the symbols of the study do not cover the research part of the dataset",
    );
  }
  const folds = foldsFor(spec, grid.length);
  const setups = spec.strategies.map(({ name, grid: axes }): Setup => {
    const found = findStrategy(name, options.sources ?? STRATEGIES);
    const source = axes ? withAxes(found, axes) : found;
    if (source.grid.length === 0) {
      throw new GauntletError("invalid-config", `${name} has an empty grid`);
    }
    return { source, grid, folds, from: window.tested };
  });
  return { data, window, holdout, setups };
}

export type LeakageRow = {
  readonly strategy: string;
  readonly params: StrategyParams;
  readonly report: LeakageReport;
};

// The leakage test for every configuration and not only the best one. It
// needs no costs and no ledger, so it can run while a strategy is written.
export function studyLeakage(
  options: Omit<StudyOptions, "ledger">,
  cuts: number,
): LeakageRow[] {
  const prng = new Prng(options.spec.seed);
  return planStudy(options).setups.flatMap(({ source, ...where }) =>
    source.grid.map((params) => ({
      strategy: source.name,
      params,
      report: strategyLeakage(
        { source, params, ...where, to: where.grid.length },
        { prng: prng.fork(source.name).fork("leakage"), cuts },
      ),
    })),
  );
}

// Runs every configuration of every strategy on the research part, writes them
// all to the ledger, takes the best of each strategy, and puts it before the
// gates. The holdout is opened once, for those that passed all the others.
export async function runStudy(options: StudyOptions): Promise<StudyResult> {
  const { spec, ledger, signal } = options;
  const { purgeBars } = spec.splits;
  const { data, window, holdout, setups } = planStudy(options);

  const families: Attempt[][] = [];
  for (const setup of setups) {
    const family: Attempt[] = [];
    for (const params of setup.source.grid) {
      if (signal?.aborted) throw new GauntletError("cancelled", "cancelled");
      family.push(attempt(setup, params, spec));
    }
    families.push(family);
  }

  const dataset = datasetDigest(options.data.manifest);
  const setting = settingDigest(spec);
  const trials = await ledger.record(
    families.flatMap((family) =>
      family.map(({ params, result }) => ({
        strategy: result.strategy,
        params,
        dataset,
        setting,
        bars: result.returns.length,
        sharpe: sharpeOf(result),
      })),
    ),
  );

  const everything = returnsMatrix(families.flat());
  const judged = families.map((family, index) => {
    const setup = setups[index] as Setup;
    const best = family.reduce((a, b) =>
      sharpeOf(b.result) > sharpeOf(a.result) ? b : a,
    );
    const around = new Set(
      neighbours(setup.source.grid, best.params).map(canonicalJson),
    );
    const candidate = candidateOf(options, setup, best, {
      window,
      neighbours: family
        .filter((item) => around.has(canonicalJson(item.params)))
        .map((item) => sharpeOf(item.result)),
      family: returnsMatrix(family),
      everything,
      strategies: families.length,
      trials,
      purgeBars,
    });
    return { setup, best, verdicts: judge(candidate, spec.gates) };
  });

  const passed = judged.filter(({ verdicts }) =>
    verdicts.every((verdict) => verdict.passed),
  );
  const opened = new Map<Attempt, HoldoutResult>();
  if (passed.length > 0) {
    const { data: whole, opening } = await holdout.open(ledger, {
      study: specDigest(spec),
      dataset,
      name: options.data.manifest.name,
      symbols: [...data.candles.keys()].sort(),
      from: window.holdoutAt,
      to: window.endAt,
    });
    const full = gridOf(whole);
    for (const { setup, best } of passed) {
      const { result } = attempt(
        { ...setup, grid: full, folds: foldsFor(spec, full.length) },
        best.params,
        spec,
      );
      opened.set(best, {
        returns: result.returns.slice(window.holdout - window.tested),
        barsPerYear: result.barsPerYear,
        opening,
      });
    }
  }

  const bundles = judged.map(({ best, verdicts }) => {
    const look = opened.get(best);
    return sealBundle(options, best.result, {
      trials,
      holdout: look,
      gates: [...verdicts, judgeHoldout(best.result, look, spec.gates)],
    });
  });
  return {
    spec,
    window,
    symbols: [...data.candles.keys()],
    bundles,
    trials: families.flatMap((family, index) =>
      family.map((item) => trialRow(item, item === judged[index]?.best)),
    ),
    chosen: judged.map(({ best }) => best.result),
    forecasts: spec.forecasts
      ? compareForecasts(gridOf(holdout.research), spec.forecasts)
      : [],
  };
}

function trialRow({ params, result }: Attempt, chosen: boolean): TrialRow {
  return {
    strategy: result.strategy,
    params,
    sharpe: sharpeOf(result),
    grossSharpe: annualSharpe(result.gross, result.barsPerYear),
    trades: result.trades,
    turnover: sumOf(result.turnover),
    chosen,
  };
}

function candidateOf(
  { spec, data }: StudyOptions,
  setup: Setup,
  best: Attempt,
  rest: Pick<
    Candidate,
    | "neighbours"
    | "family"
    | "everything"
    | "strategies"
    | "trials"
    | "purgeBars"
  > & { readonly window: StudyWindow },
): Candidate {
  const { window, ...shared } = rest;
  const { source, grid, folds, from } = setup;
  const { params, targets, result } = best;
  const prng = new Prng(spec.seed).fork(source.name);
  return {
    ...shared,
    result,
    costs: spec.costs,
    prng,
    rerun: ({ costs, extraDelay, capitalFactor }: Variation) =>
      backtest(
        grid,
        targets,
        costs ?? spec.costs,
        {
          ...spec.execution,
          delayBars: spec.execution.delayBars + (extraDelay ?? 0),
          capital: spec.execution.capital * (capitalFactor ?? 1),
        },
        { strategy: source.name, params },
      ),
    leakage: (cuts) =>
      strategyLeakage(
        { source, params, grid, folds, from, to: grid.length },
        { prng: prng.fork("leakage"), cuts },
      ),
    wholeUniverse() {
      if (!isPicked(spec.universe, data)) return undefined;
      const all = gridOf(knownAt(data, window.holdoutAt));
      return sharpeOf(
        attempt({ source, grid: all, folds, from }, params, spec).result,
      );
    },
    market(symbol) {
      const all = gridOf(knownAt(data, window.holdoutAt));
      const close = all.symbols.find((item) => item.symbol === symbol)?.candles
        .close;
      if (!close) {
        throw new GauntletError("not-found", `the dataset has no ${symbol}`);
      }
      return Float64Array.from(
        { length: result.returns.length },
        (_, row) =>
          (close[from + row] as number) / (close[from + row - 1] as number) - 1,
      );
    },
  };
}

function manifestOf(manifest: DatasetManifest): DatasetManifest {
  const { name, source, symbols, intervalMs, from, to, rows, files } = manifest;
  return {
    name,
    source,
    symbols,
    intervalMs,
    from,
    to,
    rows,
    files,
    ...(manifest.fetchedAt === undefined
      ? {}
      : { fetchedAt: manifest.fetchedAt }),
  };
}

function sealBundle(
  { spec, data }: StudyOptions,
  result: Backtest,
  found: {
    readonly trials: number;
    readonly holdout: HoldoutResult | undefined;
    readonly gates: readonly GateVerdict[];
  },
): EvidenceBundle {
  const { strategy, params, returns, barsPerYear } = result;
  const years = returns.length / barsPerYear;
  const metrics: Record<string, number> = {
    bars: returns.length,
    years,
    sharpe: sharpeOf(result),
    grossSharpe: annualSharpe(result.gross, barsPerYear),
    returnPerYear: sumOf(returns) / years,
    costPerYear: (sumOf(result.costs) - sumOf(result.funding)) / years,
    fundingPerYear: sumOf(result.funding) / years,
    turnoverPerYear: sumOf(result.turnover) / years,
    meanExposure: sumOf(result.exposure) / returns.length,
    maxDrawdown: maxDrawdown(returns),
    trades: result.trades,
    blockedTrades: result.blocked,
    settledSymbols: result.settled.length,
    // 0 means that the holdout is still locked.
    holdoutOpening: found.holdout?.opening ?? 0,
  };
  if (found.holdout) {
    metrics.holdoutSharpe = annualSharpe(
      found.holdout.returns,
      found.holdout.barsPerYear,
    );
  }
  const dataset = manifestOf(data.manifest);
  const body = {
    id: `evidence_${digest({ study: specDigest(spec), dataset: dataset.files, strategy, params }).slice(0, 24)}`,
    strategy,
    params,
    dataset,
    trials: found.trials,
    seed: spec.seed,
    costs: spec.costs,
    metrics,
    gates: found.gates,
    passed: found.gates.every((verdict) => verdict.passed),
    // Evidence is as old as its data. The time of the run is not part of it,
    // or no two runs would agree.
    createdAt: dataset.to,
  };
  return { ...body, digest: digest(body) };
}
