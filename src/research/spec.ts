import { type Decoded, decoders as d, decode } from "../base/decode.ts";
import { GauntletError, messageOf } from "../base/errors.ts";
import { digest, parseJson } from "../base/json.ts";
import { checkCosts, checkExecution, DEFAULT_EXECUTION } from "./backtest.ts";
import { DEFAULT_GATES, gateDecoder } from "./gates.ts";
import { universeDecoder } from "./universe.ts";

const bars = d.integer({ min: 1, max: 10_000_000 });
const rate = d.number({ min: 0, max: 1 });

const specDecoder = d.object({
  name: d.refine(
    d.string({ min: 1, max: 80 }),
    (value) => /^[a-z0-9][a-z0-9-]*$/.test(value),
    "a name of small letters, digits, and dashes",
  ),
  // Relative to the study file.
  dataset: d.string({ min: 1 }),
  // Directory of the trial journal, relative to the study file. Studies on
  // the same idea or the same data belong in one.
  ledger: d.string({ min: 1 }),
  universe: d.withDefault(universeDecoder, "all"),
  strategies: d.array(
    d.object({
      name: d.string({ min: 1 }),
      grid: d.optional(d.record(d.array(d.number(), { min: 1, max: 100 }))),
    }),
    { min: 1, max: 50 },
  ),
  splits: d.object({
    mode: d.enumeration(["anchored", "rolling"]),
    trainBars: bars,
    testBars: bars,
    purgeBars: d.integer({ min: 0, max: 100_000 }),
    // The last part of the data, which nothing but the holdout gate sees.
    holdoutShare: d.number({ min: 0.05, max: 0.5 }),
  }),
  costs: d.object({
    takerFee: rate,
    makerFee: d.number({ min: -0.01, max: 1 }),
    halfSpread: rate,
    impact: rate,
    funding: d.boolean,
  }),
  execution: d.withDefault(
    d.object({
      delayBars: d.withDefault(
        d.integer({ min: 1, max: 1000 }),
        DEFAULT_EXECUTION.delayBars,
      ),
      capital: d.withDefault(d.number({ min: 1 }), DEFAULT_EXECUTION.capital),
      maxGross: d.withDefault(d.number(), DEFAULT_EXECUTION.maxGross),
      band: d.withDefault(rate, DEFAULT_EXECUTION.band),
      maxParticipation: d.withDefault(rate, DEFAULT_EXECUTION.maxParticipation),
      staleBars: d.withDefault(bars, DEFAULT_EXECUTION.staleBars),
    }),
    DEFAULT_EXECUTION,
  ),
  gates: d.withDefault(gateDecoder, DEFAULT_GATES),
  forecasts: d.optional(
    d.object({ horizon: bars, trainBars: bars, refitBars: bars }),
  ),
  seed: d.integer({ min: 0, max: 0xffffffff }),
  // What a reader of the report has to know and the data does not say. They
  // are printed with the limits.
  notes: d.withDefault(d.array(d.string({ min: 1 }), { max: 50 }), []),
});

export type StudySpec = Decoded<typeof specDecoder>;

export function readSpec(value: unknown): StudySpec {
  const spec = decode(specDecoder, value);
  checkExecution(spec.execution);
  checkCosts(spec.costs);
  const names = spec.strategies.map((item) => item.name);
  if (new Set(names).size !== names.length) {
    throw new GauntletError(
      "invalid-config",
      "a strategy is in the study twice",
    );
  }
  return spec;
}

export function parseSpec(text: string): StudySpec {
  let value: unknown;
  try {
    value = parseJson(text);
  } catch (error) {
    throw new GauntletError(
      "invalid-config",
      `the study is not JSON: ${messageOf(error)}`,
      { cause: error },
    );
  }
  return readSpec(value);
}

// What the study asks, whatever it is called and wherever its files are. The
// digest is of the finished values, so writing out a default changes nothing.
export function specDigest(spec: StudySpec): string {
  const { name: _, dataset: __, ledger: ___, notes: ____, ...rest } = spec;
  return digest(rest);
}

// What decides the result of one configuration. Gates are not in it: moving a
// threshold is not another trial.
export function settingDigest(spec: StudySpec): string {
  const { universe, splits, costs, execution, seed } = spec;
  return digest({ universe, splits, costs, execution, seed });
}
