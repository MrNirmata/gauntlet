import { type Decoder, decoders as d, decode } from "../../base/decode.ts";
import { GauntletError } from "../../base/errors.ts";
import { digest, type JsonObject } from "../../base/json.ts";
import {
  dieboldMariano,
  type ForecastComparison,
  mean,
  type Series,
} from "../../stats/index.ts";

// A fitted model as JSON. The digest covers the kind and the state, so a
// model named in a report is that model, and one that was edited does not
// load.
export type SavedModel = {
  readonly kind: string;
  readonly state: JsonObject;
  readonly digest: string;
};

export function saveModel(kind: string, state: JsonObject): SavedModel {
  return { kind, state, digest: digest({ kind, state }) };
}

export function loadState<T>(
  kind: string,
  saved: SavedModel,
  decoder: Decoder<T>,
): T {
  if (saved.kind !== kind) {
    throw new GauntletError(
      "invalid-argument",
      `expected a ${kind} model, got ${saved.kind}`,
    );
  }
  if (digest({ kind, state: saved.state }) !== saved.digest) {
    throw new GauntletError(
      "corrupt",
      `the ${kind} model does not match its digest`,
    );
  }
  return decode(decoder, saved.state);
}

export const vector = d.map(d.array(d.number()), (items) =>
  Float64Array.from(items),
);

// The loss for a variance forecast that puts models in the right order even
// though the true variance is never seen and a noisy stand-in takes its place
// (Patton, 2011). Zero when the forecast is exact.
export function qlike(actual: number, forecast: number): number {
  if (!(actual > 0 && forecast > 0)) {
    throw new GauntletError(
      "invalid-argument",
      `a variance of ${actual} and a forecast of ${forecast}`,
    );
  }
  const ratio = actual / forecast;
  return ratio - Math.log(ratio) - 1;
}

export type BenchmarkResult = {
  readonly modelLoss: number;
  readonly naiveLoss: number;
  readonly test: ForecastComparison;
  // The model loses less, and the difference is significant at the level.
  readonly beatsNaive: boolean;
};

// Out-of-sample losses of a model against those of the simplest thing that
// could be done instead.
export function againstNaive(
  naiveLoss: Series,
  modelLoss: Series,
  options: { readonly horizon?: number; readonly level?: number } = {},
): BenchmarkResult {
  const test = dieboldMariano(naiveLoss, modelLoss, {
    horizon: options.horizon ?? 1,
    alternative: "greater",
  });
  return {
    modelLoss: mean(modelLoss),
    naiveLoss: mean(naiveLoss),
    test,
    beatsNaive: test.pValue < (options.level ?? 0.05),
  };
}
