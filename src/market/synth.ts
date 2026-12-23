import { GauntletError } from "../base/errors.ts";
import { fixed } from "../base/fixed.ts";
import { Prng } from "../base/prng.ts";
import { buildDataset, type Dataset, type DatasetInput } from "./dataset.ts";
import { DAY_MS, HOUR_MS, YEAR_MS } from "./interval.ts";
import { FUNDING_CAP_PER_HOUR } from "./quality.ts";
import { candleSeries, fundingSeries } from "./series.ts";
import type { Candle, FundingRate, Instrument } from "./types.ts";

// Drift and volatility are per year, and a year is 365 days of 24 hours.
export type Process =
  | {
      // The null of most textbooks. drift is that of the price: the log return
      // has drift - volatility^2 / 2.
      readonly kind: "gbm";
      readonly drift: number;
      readonly volatility: number;
    }
  | {
      // Merton: a GBM with jumps in the log price, normal, at Poisson times,
      // of each symbol on its own.
      readonly kind: "jump";
      readonly drift: number;
      readonly volatility: number;
      readonly jumpsPerYear: number;
      readonly jumpMean: number;
      readonly jumpDeviation: number;
    }
  | {
      // GARCH(1,1) in the log return around drift, Student t innovations.
      readonly kind: "garch";
      readonly drift: number;
      readonly volatility: number;
      readonly alpha: number;
      readonly beta: number;
      readonly degrees: number;
    }
  | {
      // A GBM whose parameters change. All symbols change together. A regime
      // lasts meanBars on average, and any other one is as likely to follow.
      readonly kind: "regime";
      readonly regimes: readonly {
        readonly drift: number;
        readonly volatility: number;
        readonly meanBars: number;
      }[];
    }
  | {
      // The log price goes back to where it started.
      readonly kind: "ou";
      readonly volatility: number;
      readonly halfLifeBars: number;
    }
  | {
      // Each bar's return leans toward the sign of the move over the lookback
      // before it. Holding that sign, before cost, has exactly this Sharpe
      // ratio per year in expectation, in simple returns.
      readonly kind: "momentum";
      readonly volatility: number;
      readonly lookback: number;
      readonly sharpe: number;
    }
  | {
      // Volatility clusters and tails are fat, and the simple return of the
      // next bar has mean zero whatever happened before. No strategy has an
      // edge here, so one that seems to was overfitted.
      readonly kind: "noise";
      readonly volatility: number;
      readonly alpha: number;
      readonly beta: number;
      readonly degrees: number;
    };

export type SynthOptions = {
  readonly process: Process;
  readonly seed: number;
  readonly symbols: readonly string[];
  readonly bars: number;
  readonly intervalMs?: number;
  // The open of the first candle.
  readonly from?: number;
  // Of the innovations. One number for every pair, or the whole matrix.
  readonly correlation?: number | readonly (readonly number[])[];
  readonly name?: string;
};

// What a study cannot see and should find, one value for each bar.
export type Hidden = {
  // The standard deviation of the bar's return, given the past.
  readonly volatility: Float64Array;
  readonly regime?: Uint8Array;
  // -1, 0, or 1. Known before the bar opens.
  readonly signal?: Int8Array;
  // The part of the log return that came from jumps.
  readonly jump?: Float64Array;
};

export type SyntheticMarket = {
  // For writeDataset.
  readonly input: DatasetInput;
  readonly dataset: Dataset;
  readonly hidden: ReadonlyMap<string, Hidden>;
};

const START_PRICE = 100;
const DEFAULT_FROM = Date.UTC(2024, 0, 1);
const MAX_ROWS = 20_000_000;
// Eight digits, so that prices are short decimals and stay compact on disk.
const PRICE_DIGITS = 8;
// Return of one bar. The cut is the same on both sides, so a mean of zero
// stays zero.
const MAX_SIMPLE_RETURN = 0.5;

type Shared = {
  // Turns a normal draw into a Student t one of variance 1.
  readonly tail: number;
  readonly regime: number;
};

type Move = {
  readonly logReturn: number;
  // Of the diffusion inside the bar, for the high and the low.
  readonly deviation: number;
};

type Path = {
  readonly hidden: Hidden;
  next(bar: number, normal: number, shared: Shared, closes: Float64Array): Move;
};

export function synthesize(options: SynthOptions): SyntheticMarket {
  const { process, symbols, bars } = options;
  const intervalMs = options.intervalMs ?? HOUR_MS;
  const from = options.from ?? DEFAULT_FROM;
  checkOptions(options, intervalMs, from);
  checkProcess(process);
  const root = new Prng(options.seed);
  const years = intervalMs / YEAR_MS;
  const factor = cholesky(correlationMatrix(options.correlation, symbols));
  const normals = symbols.map((symbol) => root.fork(`normal/${symbol}`));
  const paths = symbols.map((symbol) => {
    return makePath(process, bars, years, root.fork(`jump/${symbol}`));
  });
  const makers = symbols.map((symbol) => {
    return new CandleMaker(
      root.fork(`candle/${symbol}`),
      bars,
      from,
      intervalMs,
    );
  });
  const mixing = root.fork("tail");
  const switching = root.fork("regime");
  let regime = 0;
  for (let bar = 0; bar < bars; bar += 1) {
    const draws = normals.map((prng) => prng.normal());
    if (process.kind === "regime" && bar > 0) {
      regime = nextRegime(process.regimes, regime, switching);
    }
    // One draw for all symbols: bad hours are bad for everyone, and the
    // correlation of the t innovations is the one that was asked for.
    const tail =
      process.kind === "garch" || process.kind === "noise"
        ? tailScale(process.degrees, mixing)
        : 1;
    paths.forEach((path, index) => {
      const row = factor[index] as readonly number[];
      let normal = 0;
      row.forEach((weight, column) => {
        normal += weight * (draws[column] as number);
      });
      const maker = makers[index] as CandleMaker;
      maker.add(path.next(bar, normal, { tail, regime }, maker.closes));
    });
  }
  const to = from + bars * intervalMs;
  const input: DatasetInput = {
    name: options.name ?? `synthetic-${process.kind}`,
    source: "synthetic",
    intervalMs,
    asOf: to,
    candles: symbols.map((symbol, index) =>
      candleSeries(symbol, intervalMs, (makers[index] as CandleMaker).rows),
    ),
    funding: symbols.map((symbol) =>
      fundingSeries(
        symbol,
        makeFunding(symbol, from, to, root.fork(`funding/${symbol}`)),
      ),
    ),
    instruments: symbols.map(instrumentOf),
    synthetic: {
      generator: process.kind,
      seed: options.seed,
      params: {
        ...paramsOf(process),
        ...correlationParams(options.correlation),
      },
      truth: truthOf(process, years),
    },
  };
  return {
    input,
    dataset: buildDataset(input),
    hidden: new Map(
      symbols.map((symbol, index) => [symbol, (paths[index] as Path).hidden]),
    ),
  };
}

function makePath(
  process: Process,
  bars: number,
  years: number,
  prng: Prng,
): Path {
  const volatility = new Float64Array(bars);
  switch (process.kind) {
    case "gbm": {
      const deviation = process.volatility * Math.sqrt(years);
      const mean = (process.drift - process.volatility ** 2 / 2) * years;
      return {
        hidden: { volatility: volatility.fill(deviation) },
        next: (_, normal) => ({
          logReturn: mean + deviation * normal,
          deviation,
        }),
      };
    }
    case "jump": {
      const deviation = process.volatility * Math.sqrt(years);
      const { jumpMean, jumpDeviation } = process;
      const rate = process.jumpsPerYear * years;
      // The jumps add to the drift, and this takes it out again.
      const jumpDrift =
        process.jumpsPerYear * Math.expm1(jumpMean + jumpDeviation ** 2 / 2);
      const mean =
        (process.drift - process.volatility ** 2 / 2 - jumpDrift) * years;
      const jump = new Float64Array(bars);
      const total = Math.sqrt(
        deviation ** 2 + rate * (jumpMean ** 2 + jumpDeviation ** 2),
      );
      return {
        hidden: { volatility: volatility.fill(total), jump },
        next(bar, normal) {
          let size = 0;
          for (let count = poisson(rate, prng); count > 0; count -= 1) {
            size += prng.normal(jumpMean, jumpDeviation);
          }
          jump[bar] = size;
          return { logReturn: mean + deviation * normal + size, deviation };
        },
      };
    }
    case "garch": {
      const variance = garch(process, years);
      const mean = process.drift * years;
      return {
        hidden: { volatility },
        next(bar, normal, { tail }) {
          const deviation = Math.sqrt(variance.value);
          volatility[bar] = deviation;
          const shock = deviation * tail * normal;
          variance.update(shock);
          return { logReturn: mean + shock, deviation: deviation * tail };
        },
      };
    }
    case "noise": {
      const variance = garch(process, years);
      return {
        hidden: { volatility },
        next(bar, normal, { tail }) {
          const deviation = Math.sqrt(variance.value);
          volatility[bar] = deviation;
          const shock = deviation * tail * normal;
          variance.update(shock);
          return {
            logReturn: Math.log1p(clip(shock)),
            deviation: deviation * tail,
          };
        },
      };
    }
    case "regime": {
      const states = new Uint8Array(bars);
      return {
        hidden: { volatility, regime: states },
        next(bar, normal, { regime }) {
          const now = process.regimes[regime] as (typeof process.regimes)[0];
          const deviation = now.volatility * Math.sqrt(years);
          volatility[bar] = deviation;
          states[bar] = regime;
          const mean = (now.drift - now.volatility ** 2 / 2) * years;
          return { logReturn: mean + deviation * normal, deviation };
        },
      };
    }
    case "ou": {
      const { stay, deviation } = ouStep(process, years);
      return {
        hidden: { volatility: volatility.fill(deviation) },
        next(bar, normal, _, closes) {
          const close = bar === 0 ? START_PRICE : (closes[bar - 1] as number);
          const away = Math.log(close / START_PRICE);
          return {
            logReturn: (stay - 1) * away + deviation * normal,
            deviation,
          };
        },
      };
    }
    case "momentum": {
      const deviation = process.volatility * Math.sqrt(years);
      const lean = process.sharpe * Math.sqrt(years);
      const signal = new Int8Array(bars);
      const { lookback } = process;
      return {
        hidden: { volatility: volatility.fill(deviation), signal },
        next(bar, normal, _, closes) {
          const last = closes[bar - 1] ?? 0;
          const direction =
            bar > lookback
              ? Math.sign(last - (closes[bar - 1 - lookback] as number))
              : 0;
          signal[bar] = direction;
          const simple = deviation * (lean * direction + normal);
          return { logReturn: Math.log1p(clip(simple)), deviation };
        },
      };
    }
  }
}

function clip(simple: number): number {
  return Math.max(-MAX_SIMPLE_RETURN, Math.min(MAX_SIMPLE_RETURN, simple));
}

function garch(
  process: { volatility: number; alpha: number; beta: number },
  years: number,
): { readonly value: number; update(shock: number): void } {
  const { alpha, beta } = process;
  const level = process.volatility ** 2 * years;
  const omega = level * (1 - alpha - beta);
  let value = level;
  return {
    get value() {
      return value;
    },
    update(shock) {
      value = omega + alpha * shock ** 2 + beta * value;
    },
  };
}

// The exact step of the process between two bars, not an Euler one.
function ouStep(
  process: { volatility: number; halfLifeBars: number },
  years: number,
): { stay: number; deviation: number } {
  const speed = Math.LN2 / process.halfLifeBars;
  const stay = Math.exp(-speed);
  const variance =
    (process.volatility ** 2 * years * (1 - stay ** 2)) / (2 * speed);
  return { stay, deviation: Math.sqrt(variance) };
}

function nextRegime(
  regimes: readonly { readonly meanBars: number }[],
  now: number,
  prng: Prng,
): number {
  if (!prng.chance(1 / (regimes[now]?.meanBars ?? 1))) return now;
  const other = prng.int(regimes.length - 1);
  return other >= now ? other + 1 : other;
}

// sqrt((v - 2) / chi-square(v)). The chi-square is twice a gamma, drawn by the
// method of Marsaglia and Tsang, which holds for a shape above 1, and v is
// above 2.
function tailScale(degrees: number, prng: Prng): number {
  const d = degrees / 2 - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    const x = prng.normal();
    const v = (1 + c * x) ** 3;
    if (v <= 0) continue;
    const u = 1 - prng.next();
    if (Math.log(u) < x ** 2 / 2 + d - d * v + d * Math.log(v)) {
      return Math.sqrt((degrees - 2) / (2 * d * v));
    }
  }
}

// By counting exponential waits. The rate is the jumps in one bar, which is
// small.
function poisson(rate: number, prng: Prng): number {
  let count = 0;
  let waited = rate === 0 ? Number.POSITIVE_INFINITY : prng.exponential(rate);
  while (waited < 1) {
    count += 1;
    waited += prng.exponential(rate);
  }
  return count;
}

class CandleMaker {
  readonly rows: Candle[] = [];
  readonly closes: Float64Array;
  readonly #prng: Prng;
  readonly #from: number;
  readonly #intervalMs: number;
  // Of the size of the usual move, so that volume goes with large ones.
  #usual = 0;

  constructor(prng: Prng, bars: number, from: number, intervalMs: number) {
    this.#prng = prng;
    this.closes = new Float64Array(bars);
    this.#from = from;
    this.#intervalMs = intervalMs;
  }

  add({ logReturn, deviation }: Move): void {
    const bar = this.rows.length;
    const open = bar === 0 ? START_PRICE : (this.closes[bar - 1] as number);
    const close = roundPriceDigits(open * Math.exp(logReturn));
    // The maximum of a Brownian path between two known ends has a closed form,
    // and so has the minimum. They are drawn apart, which misses only how the
    // two depend on each other.
    const up = this.#extreme(logReturn, deviation);
    const down = -this.#extreme(-logReturn, deviation);
    const high = roundPriceDigits(open * Math.exp(up));
    const low = roundPriceDigits(open * Math.exp(down));
    this.#usual += (deviation - this.#usual) / Math.min(bar + 1, 500);
    const size = this.#usual === 0 ? 0 : Math.abs(logReturn) / this.#usual;
    const notional =
      1e6 * Math.exp(this.#prng.normal(0, 0.5) + 0.4 * Math.min(size, 6));
    const volume = Number((notional / close).toPrecision(6));
    this.closes[bar] = close;
    this.rows.push({
      t: this.#from + bar * this.#intervalMs,
      open,
      // Rounding cannot put these on the wrong side by more than the last
      // digit, and that is one too many.
      high: Math.max(high, open, close),
      low: Math.min(low, open, close),
      close,
      volume,
      trades: 1 + Math.round(notional / 2000),
    });
  }

  #extreme(end: number, deviation: number): number {
    const draw = Math.log(1 - this.#prng.next());
    return (end + Math.sqrt(end ** 2 - 2 * deviation ** 2 * draw)) / 2;
  }
}

function roundPriceDigits(price: number): number {
  return Number(price.toPrecision(PRICE_DIGITS));
}

const INTEREST_8H = 0.0001;
const CLAMP_8H = 0.0005;

// The documented formula for eight hours, an eighth of it paid each hour. For
// a small premium of either sign it is 0.0000125, which is what most hours on
// the exchange pay.
export function hourlyFunding(premium: number): number {
  const pull = Math.max(-CLAMP_8H, Math.min(CLAMP_8H, INTEREST_8H - premium));
  const rate = (premium + pull) / 8;
  return Math.max(-FUNDING_CAP_PER_HOUR, Math.min(FUNDING_CAP_PER_HOUR, rate));
}

// The premium is an AR(1) that has nothing to do with the price, so funding
// predicts no return in any of these markets.
const PREMIUM_STAY = 0.9;
const PREMIUM_DEVIATION = 0.0005;

function makeFunding(
  symbol: string,
  from: number,
  to: number,
  prng: Prng,
): FundingRate[] {
  const rows: FundingRate[] = [];
  const step = PREMIUM_DEVIATION * Math.sqrt(1 - PREMIUM_STAY ** 2);
  let premium = prng.normal(0, PREMIUM_DEVIATION);
  for (let t = Math.ceil(from / HOUR_MS) * HOUR_MS; t <= to; t += HOUR_MS) {
    const shown = Number(premium.toFixed(10));
    const rate = Number(hourlyFunding(shown).toFixed(10));
    rows.push({ t, symbol, rate, premium: shown });
    premium = PREMIUM_STAY * premium + prng.normal(0, step);
  }
  return rows;
}

function instrumentOf(symbol: string): Instrument {
  return {
    symbol,
    kind: "perp",
    sizeDecimals: 2,
    maxLeverage: 20,
    fundingIntervalMs: HOUR_MS,
    minNotional: fixed(10),
  };
}

function correlationMatrix(
  correlation: SynthOptions["correlation"],
  symbols: readonly string[],
): readonly (readonly number[])[] {
  const size = symbols.length;
  if (typeof correlation === "object") {
    const square =
      correlation.length === size &&
      correlation.every(
        (row, i) =>
          row.length === size &&
          row[i] === 1 &&
          row.every((value, j) => value === correlation[j]?.[i]),
      );
    if (!square) {
      throw invalid(
        "a correlation matrix is symmetric, with a row for each symbol and ones on the diagonal",
      );
    }
    return correlation;
  }
  return symbols.map((_, i) =>
    symbols.map((_, j) => (i === j ? 1 : (correlation ?? 0))),
  );
}

// Lower triangular L with L L' = matrix.
function cholesky(
  matrix: readonly (readonly number[])[],
): readonly (readonly number[])[] {
  const lower: number[][] = [];
  matrix.forEach((row, i) => {
    const made: number[] = [];
    lower.push(made);
    for (let j = 0; j <= i; j += 1) {
      const other = lower[j] as number[];
      let rest = row[j] as number;
      for (let k = 0; k < j; k += 1) {
        rest -= (made[k] as number) * (other[k] as number);
      }
      if (i !== j) {
        made.push(rest / (other[j] as number));
      } else if (rest > 1e-12) {
        made.push(Math.sqrt(rest));
      } else {
        throw invalid("no set of returns has these correlations");
      }
    }
  });
  return lower;
}

function correlationParams(
  correlation: SynthOptions["correlation"],
): Record<string, number> {
  if (correlation === undefined) return {};
  if (typeof correlation === "number") return { correlation };
  const params: Record<string, number> = {};
  correlation.forEach((row, i) => {
    row.slice(0, i).forEach((value, j) => {
      params[`correlation.${j}.${i}`] = value;
    });
  });
  return params;
}

function paramsOf(process: Process): Record<string, number> {
  if (process.kind === "regime") {
    return Object.fromEntries(
      process.regimes.flatMap((regime, index) =>
        Object.entries(regime).map(([key, value]) => [
          `regime.${index}.${key}`,
          value,
        ]),
      ),
    );
  }
  const { kind: _, ...params } = process;
  return params;
}

function truthOf(process: Process, years: number): Record<string, number> {
  switch (process.kind) {
    case "gbm":
      return { logDrift: process.drift - process.volatility ** 2 / 2 };
    case "jump": {
      const { jumpsPerYear, jumpMean, jumpDeviation, volatility } = process;
      const jumps = jumpsPerYear * (jumpMean ** 2 + jumpDeviation ** 2);
      return { totalVolatility: Math.sqrt(volatility ** 2 + jumps) };
    }
    case "garch":
      return { persistence: process.alpha + process.beta };
    case "noise":
      return { persistence: process.alpha + process.beta, sharpe: 0 };
    case "regime": {
      const all = process.regimes.reduce((sum, item) => sum + item.meanBars, 0);
      return Object.fromEntries(
        process.regimes.map((item, index) => [
          `share.${index}`,
          item.meanBars / all,
        ]),
      );
    }
    case "ou":
      return { stay: ouStep(process, years).stay };
    case "momentum":
      return {
        sharpe: process.sharpe,
        sharpePerBar: process.sharpe * Math.sqrt(years),
      };
  }
}

function checkOptions(
  { seed, symbols, bars }: SynthOptions,
  intervalMs: number,
  from: number,
): void {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw invalid("a seed is an integer from 0 to 2^32 - 1");
  }
  if (symbols.length === 0 || new Set(symbols).size !== symbols.length) {
    throw invalid("a market needs symbols, each one once");
  }
  if (!Number.isInteger(bars) || bars < 1 || bars * symbols.length > MAX_ROWS) {
    throw invalid(`bars times symbols must be 1 to ${MAX_ROWS}`);
  }
  if (
    !Number.isInteger(intervalMs) ||
    intervalMs < 1000 ||
    intervalMs > DAY_MS
  ) {
    throw invalid("the interval must be from a second to a day");
  }
  if (!Number.isSafeInteger(from) || from < 0 || from % intervalMs !== 0) {
    throw invalid("the start must be on the grid of the interval");
  }
}

function checkProcess(process: Process): void {
  for (const [name, value] of Object.entries(paramsOf(process))) {
    if (!Number.isFinite(value)) throw invalid(`${name} is not a number`);
    const signed = /(?:drift|jumpMean|sharpe)$/.test(name);
    if (!signed && value < 0) throw invalid(`${name} is negative`);
  }
  switch (process.kind) {
    case "garch":
    case "noise":
      if (process.alpha + process.beta >= 1) {
        throw invalid("alpha + beta must be under 1, or there is no variance");
      }
      if (process.degrees <= 2) {
        throw invalid("degrees must be over 2, or there is no variance");
      }
      return;
    case "regime":
      if (process.regimes.length < 2 || process.regimes.length > 255) {
        throw invalid("a switching market has 2 to 255 regimes");
      }
      if (process.regimes.some(({ meanBars }) => meanBars < 1)) {
        throw invalid("a regime lasts a bar or more");
      }
      return;
    case "ou":
      if (process.halfLifeBars <= 0) {
        throw invalid("the half-life must be positive");
      }
      return;
    case "momentum":
      if (!Number.isInteger(process.lookback) || process.lookback < 1) {
        throw invalid("the lookback is one bar or more");
      }
      return;
    case "gbm":
    case "jump":
      return;
  }
}

function invalid(message: string): GauntletError {
  return new GauntletError("invalid-argument", message);
}
