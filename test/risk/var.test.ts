import { describe, expect, it } from "vitest";
import { Prng } from "../../src/base/prng.ts";
import { loadDataset } from "../../src/market/dataset.ts";
import {
  ewmaCovariance,
  ledoitWolf,
  type ReturnPanel,
  returnPanel,
} from "../../src/risk/returns.ts";
import {
  cornishFisher,
  filteredResults,
  historicalRisk,
  RiskModel,
} from "../../src/risk/var.ts";
import { backtestVar } from "../../src/risk/var-backtest.ts";
import { DAY, START } from "./desk.ts";

const LW_INTENSITY = 0.08283982857079655;
const LW_MATRIX = [
  [1.03475e-5, 9.648520882301435e-6, 4.198642462025299e-7],
  [9.648520882301435e-6, 1.0508611111111112e-5, 4.165668706871859e-7],
  [4.198642462025299e-7, 4.165668706871859e-7, 6.456666666666667e-6],
];

function panel(
  columns: readonly (readonly number[])[],
  step = DAY,
): ReturnPanel {
  return {
    intervalMs: step,
    t: START,
    symbols: columns.map((_, index) => `S${index}`),
    length: columns[0]?.length ?? 0,
    returns: columns.map((column) => Float64Array.from(column)),
  };
}

describe("covariance", () => {
  // The answers come from a transcription of the paper into Python, which
  // sums over both orders of each pair as the paper does.
  it("is shrunk as Ledoit and Wolf do it", () => {
    const rows = Array.from({ length: 40 }, (_, t) => {
      const a = (((t * 7) % 11) - 5) / 1000;
      return [a, a + (((t * 5) % 7) - 3) / 3000, (((t * 3) % 13) - 6) / 1500];
    });
    const columns = [0, 1, 2].map((i) => rows.map((row) => row[i] as number));
    const { matrix, intensity } = ledoitWolf(panel(columns));
    expect(intensity).toBeCloseTo(LW_INTENSITY, 12);
    LW_MATRIX.forEach((row, i) => {
      row.forEach((value, j) => {
        expect(matrix.get(i, j) / value).toBeCloseTo(1, 10);
      });
    });
  });

  it("follows the last days with the weights it was given", () => {
    const prng = new Prng(3);
    const columns = [0, 1].map(() =>
      Array.from({ length: 60 }, () => prng.normal(0, 0.02)),
    );
    const decay = 0.9;
    const [a, b] = columns as [number[], number[]];
    let sum = 0;
    let weights = 0;
    for (let age = 0; age < 60; age += 1) {
      const row = 59 - age;
      sum += decay ** age * (a[row] as number) * (b[row] as number);
      weights += decay ** age;
    }
    expect(ewmaCovariance(panel(columns), decay).get(0, 1)).toBeCloseTo(
      sum / weights,
      15,
    );
  });
});

describe("tail measures", () => {
  it("take the hundredth worst of ten thousand, and the mean past it", () => {
    const losses = Float64Array.from({ length: 100 }, (_, i) => -(i + 1));
    expect(historicalRisk(losses, 0.99).valueAtRisk).toBe(99);
    expect(historicalRisk(losses, 0.99).shortfall).toBeCloseTo(100, 9);
    expect(historicalRisk(losses, 0.95).valueAtRisk).toBe(95);
    expect(historicalRisk(losses, 0.95).shortfall).toBeCloseTo(98, 9);
  });

  // By numeric integration of the expansion over its tail, in Python.
  it("follow Cornish and Fisher", () => {
    for (const [skewness, excess, quantile, mean] of [
      [0, 0, 2.32634787, 2.66521422],
      [-0.5, 1, 2.83370904, 3.4900194],
      [-0.3, 2, 2.98064766, 3.88965572],
      [0.2, 1.5, 2.51491281, 3.16436394],
    ] as const) {
      const risk = cornishFisher(1, { skewness, excess }, 0.99);
      expect(risk.valueAtRisk).toBeCloseTo(quantile, 7);
      expect(risk.shortfall).toBeCloseTo(mean, 6);
    }
  });

  it("are never below those of a normal distribution", () => {
    for (const skewness of [-3, -1, 0, 1, 3]) {
      for (const excess of [-1.5, 0, 5, 50]) {
        const risk = cornishFisher(1, { skewness, excess }, 0.99);
        expect(risk.valueAtRisk).toBeGreaterThanOrEqual(2.3263);
        expect(risk.shortfall).toBeGreaterThanOrEqual(risk.valueAtRisk);
      }
    }
  });

  it("scale old results to the volatility of now", () => {
    const calm = Array.from({ length: 500 }, (_, i) => (i % 2 ? 0.01 : -0.01));
    const loud = calm.map((value) => value * 5);
    const quiet = historicalRisk(
      filteredResults(Float64Array.from([...loud, ...calm]), 0.94),
      0.99,
    ).valueAtRisk;
    const storm = historicalRisk(
      filteredResults(Float64Array.from([...calm, ...loud]), 0.94),
      0.99,
    ).valueAtRisk;
    expect(storm).toBeGreaterThan(4 * quiet);
  });
});

describe("the backtests", () => {
  const days = (hits: readonly number[]): boolean[] =>
    Array.from({ length: 250 }, (_, day) => hits.includes(day));

  it("give the statistics of Kupiec and Christoffersen", () => {
    const report = backtestVar(days([50, 51, 52, 120, 200]), 0.99);
    expect(report).toMatchObject({ exceedances: 5, days: 250 });
    expect(report.coverage.statistic).toBeCloseTo(1.95680979, 7);
    expect(report.coverage.pValue).toBeCloseTo(0.16185492, 7);
    expect(report.independence.statistic).toBeCloseTo(9.89465443, 7);
    expect(report.independence.pValue).toBeCloseTo(0.0016575958, 9);
    expect(report.conditional.statistic).toBeCloseTo(11.85146422, 7);
  });

  it("reject too many losses, and losses that come together", () => {
    const often = days(Array.from({ length: 15 }, (_, i) => i * 16));
    expect(backtestVar(often, 0.99).coverage.pValue).toBeLessThan(0.001);
    expect(backtestVar(often, 0.99).independence.pValue).toBeGreaterThan(0.05);
  });
});

// Student t with 5 degrees of freedom, scaled to variance 1.
function heavy(prng: Prng): number {
  let sum = 0;
  for (let i = 0; i < 5; i += 1) sum += prng.normal(0, 1) ** 2;
  return (prng.normal(0, 1) / Math.sqrt(sum / 5)) * Math.sqrt(3 / 5);
}

// Two correlated symbols whose volatility comes in clusters (GARCH(1,1)).
function market(seed: number, length: number): number[][] {
  const prng = new Prng(seed);
  const columns: number[][] = [[], []];
  let variance = 0.03 ** 2;
  let last = 0;
  for (let day = 0; day < length; day += 1) {
    variance = 0.03 ** 2 * 0.05 + 0.1 * last ** 2 + 0.85 * variance;
    const deviation = Math.sqrt(variance);
    const common = heavy(prng);
    last = deviation * common;
    columns[0]?.push(last);
    columns[1]?.push(deviation * (0.6 * common + 0.8 * heavy(prng)));
  }
  return columns;
}

it("sees one loss in a hundred days go past it, or fewer", () => {
  const window = 500;
  const tested = 500;
  let exceedances = 0;
  let parametric = 0;
  let filtered = 0;
  let clustered = 0;
  for (let seed = 1; seed <= 4; seed += 1) {
    const columns = market(seed, window + tested);
    const exceeded: boolean[] = [];
    for (let day = 0; day < tested; day += 1) {
      const model = new RiskModel(
        panel(columns.map((column) => column.slice(day, day + window))),
        0.94,
      );
      const risk = model.measure([
        { symbol: "S0", value: 1000 },
        { symbol: "S1", value: -400 },
      ]);
      const [a, b] = columns.map((column) => column[day + window] as number);
      const loss = -(1000 * (a as number) - 400 * (b as number));
      exceeded.push(loss > risk.worse.valueAtRisk);
      if (loss > risk.parametric.valueAtRisk) parametric += 1;
      if (loss > risk.filtered.valueAtRisk) filtered += 1;
    }
    exceedances += exceeded.filter(Boolean).length;
    const report = backtestVar(exceeded, 0.99);
    if (report.independence.pValue < 0.01) clustered += 1;
  }
  // 20 are expected of 2,000 days. More than 32 has a chance below 0.5% when
  // the level is right.
  expect(exceedances).toBeLessThanOrEqual(32);
  expect(exceedances).toBeGreaterThan(2);
  expect(exceedances).toBeLessThanOrEqual(Math.min(parametric, filtered));
  expect(clustered).toBeLessThanOrEqual(1);
});

describe("the model of a portfolio", () => {
  const columns = market(9, 600);
  const model = new RiskModel(panel(columns), 0.97);
  const book = [
    { symbol: "S0", value: 1000 },
    { symbol: "S1", value: -400 },
  ];

  it("splits the parametric value at risk into parts that add up", () => {
    const parts = model.components(book);
    const sum = parts.reduce((total, item) => total + item.component, 0);
    expect(sum).toBeCloseTo(model.measure(book).parametric.valueAtRisk, 8);
  });

  it("says what an order adds, and that a hedge takes away", () => {
    const more = model.contribution(book, { symbol: "S0", value: 500 });
    expect(more.added).toBeGreaterThan(0);
    const hedge = model.contribution(book, { symbol: "S0", value: -500 });
    expect(hedge.added).toBeLessThan(0);
    expect(hedge.after).toBeCloseTo(
      model.measure([
        { symbol: "S0", value: 500 },
        { symbol: "S1", value: -400 },
      ]).worse.valueAtRisk,
      9,
    );
  });

  it("scales hours to a day by the square root of 24", () => {
    const hourly = new RiskModel(panel(columns, DAY / 24), 0.97);
    const ratio =
      hourly.measure(book).filtered.valueAtRisk /
      model.measure(book).filtered.valueAtRisk;
    expect(ratio).toBeCloseTo(Math.sqrt(24), 9);
  });

  it("refuses a symbol it has no history of", () => {
    expect(() => model.measure([{ symbol: "S9", value: 1 }])).toThrow("S9");
  });
});

it("reads the stored candles and leaves out what is too short", () => {
  const data = loadDataset("data/hyperliquid-1h");
  const series = [...data.candles.values()];
  const [first] = series;
  if (first === undefined) throw new Error("the dataset has no candles");
  const young = { ...first, symbol: "YOUNG", length: 100 };
  const { panel: history, short } = returnPanel([...series, young], {
    minReturns: 500,
    maxReturns: 2000,
  });
  expect(short).toEqual(["YOUNG"]);
  expect(history.symbols).toHaveLength(series.length);
  expect(history.length).toBe(2000);
  const model = new RiskModel(history, 0.97);
  const { worse } = model.measure([{ symbol: first.symbol, value: 1 }]);
  expect(worse.valueAtRisk).toBeGreaterThan(0.01);
  expect(worse.valueAtRisk).toBeLessThan(0.3);
});
