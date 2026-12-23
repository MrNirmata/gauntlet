import { describe, expect, it } from "vitest";
import { decode } from "../../src/base/decode.ts";
import { Prng } from "../../src/base/prng.ts";
import type { Backtest } from "../../src/research/backtest.ts";
import {
  type Candidate,
  DEFAULT_GATES,
  GATES,
  type Gate,
  gateDecoder,
  judge,
  judgeHoldout,
} from "../../src/research/gates.ts";
import {
  annualSharpe,
  blockReturns,
  dependentSharpeStats,
  expectedShortfall,
  maxDrawdown,
} from "../../src/research/metrics.ts";
import { Matrix } from "../../src/stats/index.ts";

const BARS = 2400;
const YEAR = 2190;

// Returns with exactly this yearly Sharpe ratio.
function series(seed: number, sharpe: number, bars = BARS): Float64Array {
  const prng = new Prng(seed);
  const raw = Float64Array.from({ length: bars }, () => prng.normal());
  const mean = raw.reduce((a, b) => a + b, 0) / bars;
  const spread = Math.sqrt(
    raw.reduce((a, b) => a + (b - mean) ** 2, 0) / (bars - 1),
  );
  const target = sharpe / Math.sqrt(YEAR);
  return raw.map((value) => 0.004 * ((value - mean) / spread + target));
}

function result(
  returns: Float64Array,
  changes: Partial<Backtest> = {},
): Backtest {
  const zero = new Float64Array(returns.length);
  const contributions = new Float64Array(returns.length * 4);
  returns.forEach((value, row) => {
    contributions.fill(value / 4, row * 4, (row + 1) * 4);
  });
  return {
    strategy: "s",
    params: {},
    t: zero,
    returns,
    gross: returns,
    costs: zero,
    funding: zero,
    turnover: zero,
    exposure: zero,
    contributions,
    symbols: ["A", "B", "C", "D"],
    trades: 500,
    participation: new Float64Array(500).fill(0.001),
    blocked: 0,
    settled: [],
    ruined: false,
    barsPerYear: YEAR,
    ...changes,
  };
}

function candidate(changes: Partial<Candidate> = {}): Candidate {
  const good = series(1, 8);
  const family = Matrix.fromColumns([
    good,
    good.map((value) => value * 0.9),
    good.map((value, i) => value + 0.001 * Math.sin(i)),
    series(2, -3),
    series(3, -4),
    series(4, -5),
  ]);
  return {
    result: result(good),
    costs: {
      takerFee: 0.00045,
      makerFee: 0.0001,
      halfSpread: 0.0002,
      impact: 0.01,
      funding: true,
    },
    rerun: () => result(series(1, 5)),
    leakage: (cuts) => ({ clean: true, cuts, compared: 100, leaks: [] }),
    neighbours: [6, 7, 7.5],
    family,
    everything: family,
    strategies: 1,
    trials: 20,
    purgeBars: 5,
    wholeUniverse: () => undefined,
    market: () => series(9, 0),
    prng: new Prng(1),
    ...changes,
  };
}

const failed = (changes: Partial<Candidate>): string[] =>
  judge(candidate(changes), DEFAULT_GATES)
    .filter((verdict) => !verdict.passed)
    .map((verdict) => verdict.gate);

describe("the measures", () => {
  it("Sharpe ratio is yearly, and 0 for a strategy that did nothing", () => {
    expect(annualSharpe(series(1, 2), YEAR)).toBeCloseTo(2, 10);
    expect(annualSharpe(new Float64Array(10), YEAR)).toBe(0);
    expect(annualSharpe(new Float64Array(10).fill(0.01), YEAR)).toBe(0);
  });

  it("drawdown is the largest fall from a high", () => {
    // 1.1, 0.88, 0.968, 0.7744: a fall of 29.6% from 1.1.
    const values = Float64Array.from([0.1, -0.2, 0.1, -0.2]);
    expect(maxDrawdown(values)).toBeCloseTo(1 - 0.7744 / 1.1, 12);
    expect(maxDrawdown(Float64Array.from([-0.5]))).toBe(0.5);
  });

  it("shortfall is the mean of the worst, and blocks compound", () => {
    const values = Float64Array.from([-4, 3, -2, 1, 0, 1, 2, 3, 4, 5]);
    expect(expectedShortfall(values, 0.2)).toBe(3);
    expect(expectedShortfall(values, 0.01)).toBe(4);
    const blocks = blockReturns(Float64Array.from([0.1, 0.1, 1, 1, 9]), 2);
    expect(blocks[0]).toBeCloseTo(0.21, 12);
    expect(blocks[1]).toBeCloseTo(3, 12);
    expect(blocks).toHaveLength(2);
  });

  it("counts fewer observations when returns follow each other", () => {
    const prng = new Prng(1);
    const steps = Float64Array.from({ length: 4000 }, () => prng.normal());
    let before = 0;
    const sticky = steps.map((value) => {
      before = 0.6 * before + value;
      return before;
    });
    expect(dependentSharpeStats(steps).n).toBeGreaterThan(3500);
    // The long-run variance is (1 + 0.6) / (1 - 0.6) = 4 times the variance.
    const { n } = dependentSharpeStats(sticky);
    expect(n).toBeGreaterThan(800);
    expect(n).toBeLessThan(1400);
  });
});

describe("the gates", () => {
  it("let a candidate through that has nothing wrong with it", () => {
    expect(failed({})).toEqual([]);
    expect(GATES.map((gate) => gate.id)).toHaveLength(15);
  });

  const good = series(1, 8);
  const split = (weights: readonly number[]) => {
    const contributions = new Float64Array(BARS * 4);
    good.forEach((value, row) => {
      weights.forEach((weight, s) => {
        contributions[row * 4 + s] = value * weight;
      });
    });
    return contributions;
  };
  const cases: [string, Partial<Candidate>][] = [
    ["observations", { result: result(good, { trades: 99 }) }],
    [
      "leakage",
      {
        leakage: (cuts) => ({
          clean: false,
          cuts,
          compared: 1,
          leaks: [
            {
              cut: 5,
              bar: 5,
              symbol: "A",
              alteration: "mirror",
              before: 1,
              after: 0,
            },
          ],
        }),
      },
    ],
    ["costs", { costs: { ...candidate().costs, takerFee: 0 } }],
    ["costs", { costs: { ...candidate().costs, funding: false } }],
    ["plateau", { neighbours: [0.2, 0.4, 7] }],
    ["deflated-sharpe", { trials: 1e12 }],
    [
      "symbols",
      {
        result: result(good, { contributions: split([1.3, -0.1, -0.1, -0.1]) }),
      },
    ],
    ["universe", { wholeUniverse: () => 1 }],
    [
      "capacity",
      {
        result: result(good, {
          participation: new Float64Array(500).fill(0.09),
        }),
      },
    ],
    ["tail", { result: result(good, { ruined: true }) }],
    ["market", { market: () => good }],
    ["market", { market: () => good.map((value) => -value) }],
  ];
  it.each(cases)("%s fails alone for its own reason", (gate, changes) => {
    expect(failed(changes)).toEqual([gate]);
  });

  it("stress looks at both reruns it asks for", () => {
    const asked: unknown[] = [];
    failed({
      rerun: (variation) => {
        asked.push(variation);
        return result(good);
      },
    });
    expect(asked).toEqual([
      {
        costs: {
          takerFee: 0.0009,
          makerFee: 0.0001,
          halfSpread: 0.0004,
          impact: 0.02,
          funding: true,
        },
        extraDelay: 1,
      },
      { capitalFactor: 5 },
    ]);
    expect(failed({ rerun: () => result(series(1, -1)) })).toEqual([
      "stress",
      "capacity",
    ]);
  });

  it("a loss fails, and so does a profit from one stretch", () => {
    expect(failed({ result: result(series(1, -1)) })).toContain("net-positive");
    const lucky = series(1, 0).map((value, i) =>
      i < BARS / 4 ? value + 0.004 : value - 0.0005,
    );
    const found = failed({
      result: result(lucky),
      family: Matrix.fromColumns([lucky, series(2, -3)]),
    });
    expect(found).toContain("periods");
  });

  it("more trials raise the bar and never lower it", () => {
    const gate = GATES.find((item) => item.id === "deflated-sharpe") as Gate;
    let before = 1;
    for (const trials of [1, 2, 10, 100, 1000, 1e6]) {
      const { observed } = gate.judge(
        candidate({ result: result(series(1, 3)), trials }),
        DEFAULT_GATES,
      ) as { observed: number };
      expect(observed, `${trials} trials`).toBeLessThanOrEqual(before);
      before = observed;
    }
    expect(before).toBeLessThan(0.1);
  });

  it("a gate that cannot be computed fails and says why", () => {
    const verdicts = judge(
      candidate({
        neighbours: [],
        market: () => {
          throw new Error("the dataset has no BTC");
        },
        leakage: () => {
          throw new Error("boom");
        },
        result: result(good, { symbols: ["A"], contributions: good }),
      }),
      DEFAULT_GATES,
    );
    const bad = verdicts.filter((verdict) => !verdict.passed);
    expect(bad.map((verdict) => verdict.gate)).toEqual([
      "leakage",
      "plateau",
      "symbols",
      "market",
    ]);
    for (const verdict of bad) {
      expect(verdict.observed).toBe("could not be computed");
    }
    expect(bad[3]?.why).toBe("the dataset has no BTC");
  });

  it("a value that is not a number is not a pass", () => {
    const verdicts = judge(
      candidate({ market: () => new Float64Array(BARS) }),
      DEFAULT_GATES,
    );
    expect(verdicts.find((item) => item.gate === "market")?.passed).toBe(false);
  });
});

describe("the holdout gate", () => {
  const research = result(series(1, 4));
  const look = (sharpe: number, opening = 1, bars = 600) =>
    judgeHoldout(
      research,
      { returns: series(5, sharpe, bars), barsPerYear: YEAR, opening },
      DEFAULT_GATES,
    ).passed;

  it("wants a quarter of what the research part showed", () => {
    expect(look(1.1)).toBe(true);
    expect(look(0.9)).toBe(false);
    expect(look(3, 1, 400)).toBe(false);
  });

  it("fails on the second opening, however good it looks", () => {
    expect(look(9, 2)).toBe(false);
  });

  it("fails when it was not opened", () => {
    expect(judgeHoldout(research, undefined, DEFAULT_GATES)).toMatchObject({
      passed: false,
      observed: "not opened",
    });
  });
});

describe("the thresholds", () => {
  it("are the defaults where a study says nothing", () => {
    expect(decode(gateDecoder, {})).toEqual(DEFAULT_GATES);
    const some = decode(gateDecoder, { stress: { costFactor: 3 } });
    expect(some.stress).toEqual({ costFactor: 3, extraDelay: 1, sharpe: 0 });
  });

  it("refuse a name that does not exist", () => {
    expect(() => decode(gateDecoder, { stres: {} })).toThrow();
    expect(() => decode(gateDecoder, { stress: { factor: 3 } })).toThrow();
    expect(() =>
      decode(gateDecoder, { overfitting: { probability: 2 } }),
    ).toThrow();
  });
});
