import type {
  CandleSeries,
  DatasetManifest,
  FundingSeries,
} from "../market/types.ts";

export type MarketData = {
  readonly candles: ReadonlyMap<string, CandleSeries>;
  readonly funding: ReadonlyMap<string, FundingSeries>;
  readonly manifest: DatasetManifest;
};

// A window onto market data that ends at `index`, the last candle that has
// closed. Reading past it throws. A strategy that peeks is a crash here and
// not a great backtest.
export type MarketView = {
  readonly index: number;
  // The time the strategy is acting: the close time of candle `index`.
  readonly now: number;
  readonly symbols: readonly string[];
  // back = 0 is the last closed candle.
  close(symbol: string, back?: number): number;
  open(symbol: string, back?: number): number;
  high(symbol: string, back?: number): number;
  low(symbol: string, back?: number): number;
  volume(symbol: string, back?: number): number;
  // The last `count` closes, oldest first.
  closes(symbol: string, count: number): Float64Array;
  // Last funding rate paid by `now`.
  funding(symbol: string): number | undefined;
};

export type StrategyParams = Readonly<Record<string, number>>;

// Target exposure per symbol as a fraction of equity, signed. A symbol that is
// left out has a target of 0.
export type Targets = ReadonlyMap<string, number>;

export type Strategy = {
  readonly name: string;
  readonly params: StrategyParams;
  // Candles needed before the first decision.
  readonly warmup: number;
  // Called once per fold with the training part only. A strategy with nothing
  // to fit leaves it out.
  fit?(data: MarketData, from: number, to: number): void;
  decide(view: MarketView): Targets;
};

export type StrategyFactory = {
  readonly name: string;
  readonly describe: string;
  // The whole grid. Its size is the number of trials the significance of the
  // best result is corrected for.
  readonly grid: readonly StrategyParams[];
  create(params: StrategyParams): Strategy;
};

export type CostModel = {
  // Fractions of notional.
  readonly takerFee: number;
  readonly makerFee: number;
  readonly halfSpread: number;
  // Cost grows with the square root of the share of the bar's volume taken.
  readonly impact: number;
  readonly funding: boolean;
};

export type BacktestResult = {
  readonly strategy: string;
  readonly params: StrategyParams;
  // One per bar, net of cost.
  readonly t: Float64Array;
  readonly returns: Float64Array;
  readonly gross: Float64Array;
  readonly costs: Float64Array;
  readonly turnover: Float64Array;
  readonly exposure: Float64Array;
  readonly barsPerYear: number;
};

export type GateVerdict = {
  readonly gate: string;
  readonly passed: boolean;
  readonly observed: number | string;
  readonly required: string;
  readonly why: string;
};

// The evidence that a strategy may move up a stage. It names the data, the
// code settings, and the number of things that were tried, and it is the
// thing the desk asks for.
export type EvidenceBundle = {
  readonly id: string;
  readonly strategy: string;
  readonly params: StrategyParams;
  readonly dataset: DatasetManifest;
  readonly trials: number;
  readonly seed: number;
  readonly costs: CostModel;
  readonly metrics: Readonly<Record<string, number>>;
  readonly gates: readonly GateVerdict[];
  readonly passed: boolean;
  readonly createdAt: number;
  // Digest of everything above.
  readonly digest: string;
};
