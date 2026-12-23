import { GauntletError, messageOf } from "../base/errors.ts";
import type { Grid } from "./data.ts";
import { logReturns } from "./features.ts";
import { againstNaive, type BenchmarkResult, qlike } from "./models/model.ts";
import {
  EwmaVariance,
  GarchVariance,
  HarVariance,
  type VarianceModel,
} from "./models/volatility.ts";
import { walkForward } from "./splits.ts";

export type ForecastOptions = {
  // Bars ahead. Forecasts do not overlap.
  readonly horizon: number;
  readonly trainBars: number;
  // Bars between two fits.
  readonly refitBars: number;
};

export type ForecastRow = {
  readonly symbol: string;
  readonly model: string;
  readonly forecasts: number;
  readonly result?: BenchmarkResult;
  // Why there is no result.
  readonly problem?: string;
};

const MODELS: readonly {
  readonly name: string;
  fit(returns: Float64Array, horizon: number): VarianceModel;
  // HAR reads variances and the other two read returns.
  readonly squares: boolean;
}[] = [
  {
    name: "har",
    fit: (squares, horizon) =>
      HarVariance.fit(squares, {
        windows: [horizon, 7 * horizon, 28 * horizon],
        horizon,
      }),
    squares: true,
  },
  {
    name: "garch",
    fit: (returns) => GarchVariance.fit(returns),
    squares: false,
  },
  { name: "ewma", fit: (returns) => EwmaVariance.fit(returns), squares: false },
];

function meanSquare(values: Float64Array): number {
  return values.reduce((sum, value) => sum + value * value, 0) / values.length;
}

// Forecasts the mean squared return of the next `horizon` bars, walking
// forward with an anchored fit, against the naive forecast that they will be
// like the last `horizon` bars. Losses are QLIKE.
export function compareForecasts(
  grid: Grid,
  { horizon, trainBars, refitBars }: ForecastOptions,
): ForecastRow[] {
  const folds = walkForward({
    length: grid.length,
    trainBars,
    testBars: refitBars,
    mode: "anchored",
    purgeBars: 0,
  });
  return grid.symbols.flatMap(({ symbol, candles }) => {
    const returns = logReturns(candles.close);
    return MODELS.map((kind): ForecastRow => {
      const { name, squares } = kind;
      const modelLoss: number[] = [];
      const naiveLoss: number[] = [];
      try {
        for (const { train, test } of folds) {
          // The first bar has no return.
          const known = returns.subarray(1, train.to);
          if (known.some(Number.isNaN)) {
            throw new GauntletError(
              "invalid-argument",
              "candles are missing in the training part",
            );
          }
          const shape = (values: Float64Array): Float64Array =>
            squares ? values.map((value) => value * value) : values;
          const model = kind.fit(shape(known), horizon);
          for (let at = test.from; at + horizon <= test.to; at += horizon) {
            const past = returns.subarray(1, at);
            const actual = meanSquare(returns.subarray(at, at + horizon));
            const naive = meanSquare(past.subarray(-horizon));
            // Bars without a trade have no variance to forecast.
            if (!(actual > 0 && naive > 0)) continue;
            modelLoss.push(qlike(actual, model.forecast(shape(past), horizon)));
            naiveLoss.push(qlike(actual, naive));
          }
        }
        return {
          symbol,
          model: name,
          forecasts: modelLoss.length,
          result: againstNaive(naiveLoss, modelLoss),
        };
      } catch (error) {
        return {
          symbol,
          model: name,
          forecasts: modelLoss.length,
          problem: messageOf(error),
        };
      }
    });
  });
}
