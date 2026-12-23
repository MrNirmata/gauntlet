import { GauntletError } from "../base/errors.ts";
import { Prng } from "../base/prng.ts";
import { Matrix } from "../stats/index.ts";
import { gridOf } from "./data.ts";
import { centredRanks } from "./features.ts";
import { uniquenessWeights } from "./labels.ts";
import { BoostedTrees } from "./models/boosting.ts";
import { fitRidge, type Sample } from "./models/linear.ts";
import { gridFrom, param } from "./parameters.ts";
import { longShort, paced, volatilityOf } from "./positions.ts";
import type {
  MarketData,
  MarketView,
  Strategy,
  StrategyFactory,
  StrategyParams,
} from "./types.ts";
import { GridView } from "./view.ts";

const VOLATILITY_BARS = 168;
const FEATURES = 6;
// The last part of the training data, which decides when the trees stop and
// whether the model is used at all.
const VALIDATION_SHARE = 0.25;
const MIN_TIMES = 40;
const SEED = "ranker";

type Row = { readonly symbol: string; readonly values: Float64Array };

// One row for each symbol that has all of its features. Training and trading
// both come through here, with a view, so they cannot disagree about what a
// feature is, and neither can see past the bar.
function rowsAt(view: MarketView): {
  readonly rows: readonly Row[];
  readonly volatility: ReadonlyMap<string, number>;
} {
  const volatility = new Map<string, number>();
  const raw: { symbol: string; values: number[] }[] = [];
  for (const symbol of view.symbols) {
    const closes = view.closes(symbol, VOLATILITY_BARS + 1);
    const deviation = volatilityOf(closes);
    if (deviation === undefined) continue;
    const last = closes[VOLATILITY_BARS] as number;
    const since = (bars: number): number =>
      Math.log(last / (closes[VOLATILITY_BARS - bars] as number)) /
      (deviation * Math.sqrt(bars));
    const recent = volatilityOf(closes.slice(-25));
    const funding = view.funding(symbol);
    if (recent === undefined || funding === undefined) continue;
    volatility.set(symbol, deviation);
    raw.push({
      symbol,
      values: [
        since(4),
        since(24),
        since(VOLATILITY_BARS),
        deviation,
        recent / deviation,
        funding,
      ],
    });
  }
  // Only the order among the symbols counts, which takes out whatever moves
  // all of them.
  const columns = Array.from({ length: FEATURES }, (_, j) =>
    centredRanks(raw.map((row) => row.values[j] as number)),
  );
  return {
    volatility,
    rows: raw.map(({ symbol }, i) => ({
      symbol,
      values: Float64Array.from(columns, (column) => column[i] as number),
    })),
  };
}

type TrainingSet = {
  readonly sample: Sample;
  readonly validation: Sample;
};

// One time step in `horizon` bars, and the target is the rank of the open to
// open return that a trade at the next open would earn.
function trainingSet(
  data: MarketData,
  from: number,
  to: number,
  horizon: number,
): TrainingSet | undefined {
  const grid = gridOf(data);
  const step = Math.max(1, Math.floor(horizon / 2));
  const first = Math.max(from, VOLATILITY_BARS);
  const times: number[] = [];
  for (let bar = first; bar + 1 + horizon < to; bar += step) times.push(bar);
  if (times.length < MIN_TIMES) return undefined;
  const weights = uniquenessWeights({
    start: times,
    end: times.map((bar) => bar + 1 + horizon),
  });
  const split = times[
    Math.floor(times.length * (1 - VALIDATION_SHARE))
  ] as number;
  type Part = { rows: Float64Array[]; y: number[]; weights: number[] };
  const fit: Part = { rows: [], y: [], weights: [] };
  const check: Part = { rows: [], y: [], weights: [] };
  const view = new GridView(grid, times[0] as number);
  times.forEach((bar, index) => {
    // A label that ends inside the validation part belongs to neither.
    const part = bar >= split ? check : bar + 1 + horizon < split ? fit : null;
    view.moveTo(bar);
    if (!part) return;
    const { rows } = rowsAt(view);
    const ahead = rows.map(({ symbol }) => {
      const open = grid.symbols.find((item) => item.symbol === symbol)?.candles
        .open;
      return (
        (open?.[bar + 1 + horizon] ?? Number.NaN) /
          (open?.[bar + 1] ?? Number.NaN) -
        1
      );
    });
    centredRanks(ahead).forEach((rank, i) => {
      if (Number.isNaN(rank)) return;
      part.rows.push((rows[i] as Row).values);
      part.y.push(rank);
      part.weights.push(weights[index] as number);
    });
  });
  if (fit.rows.length === 0 || check.rows.length === 0) return undefined;
  const sampleOf = (part: Part): Sample => ({
    x: Matrix.fromRows(part.rows),
    y: Float64Array.from(part.y),
    weights: Float64Array.from(part.weights),
  });
  return { sample: sampleOf(fit), validation: sampleOf(check) };
}

type Predictor = (row: Float64Array) => number;

const MODELS = { ridge: 0, trees: 1 } as const;

function fitModel(
  { sample, validation }: TrainingSet,
  model: number,
): Predictor | undefined {
  let predict: Predictor;
  if (model === MODELS.ridge) {
    const fitted = fitRidge(sample, 0.1);
    predict = (row) => fitted.predict(row);
  } else {
    const fitted = BoostedTrees.fit(sample, {
      loss: "squared",
      trees: 150,
      depth: 2,
      learningRate: 0.05,
      minRows: 40,
      l2: 10,
      bins: 16,
      rowShare: 0.7,
      validation,
      patience: 20,
      prng: new Prng(SEED),
    });
    predict = (row) => fitted.predict(row);
  }
  // The naive forecast is that all ranks are equal. A model that does not beat
  // it on later data has learnt nothing worth paying fees for.
  let gained = 0;
  validation.y.forEach((actual, i) => {
    const error = actual - predict(validation.x.row(i));
    gained += (validation.weights?.[i] as number) * (actual ** 2 - error ** 2);
  });
  return gained > 0 ? predict : undefined;
}

export const rankerFactory: StrategyFactory = {
  name: "ml-ranker",
  describe:
    "Ranks the symbols by a forecast of their return over the horizon, from ridge (model 0) or boosted trees (model 1), fitted again for each fold. Flat when the model did not beat a naive forecast on the end of its training part.",
  grid: gridFrom({ horizon: [12, 24, 48], model: [0, 1] }),
  create(params: StrategyParams): Strategy {
    const horizon = param(params, "horizon");
    const model = param(params, "model");
    if (!Number.isInteger(horizon) || horizon < 1) {
      throw new GauntletError("invalid-config", "horizon is a number of bars");
    }
    if (model !== MODELS.ridge && model !== MODELS.trees) {
      throw new GauntletError("invalid-config", "model is 0 or 1");
    }
    let predict: Predictor | undefined;
    return {
      name: "ml-ranker",
      params,
      warmup: VOLATILITY_BARS + 1,
      fit(data, from, to) {
        const set = trainingSet(data, from, to, horizon);
        predict = set && fitModel(set, model);
      },
      decide: paced(horizon, (view) => {
        if (!predict) return new Map();
        const { rows, volatility } = rowsAt(view);
        const scores = new Map<string, number>();
        for (const { symbol, values } of rows) {
          scores.set(symbol, predict(values));
        }
        return longShort(scores, volatility);
      }),
    };
  },
};
