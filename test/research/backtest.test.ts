import { describe, expect, it } from "vitest";
import { Prng } from "../../src/base/prng.ts";
import {
  type Backtest,
  backtest,
  DEFAULT_EXECUTION,
  type Execution,
  scaleCosts,
} from "../../src/research/backtest.ts";
import { type Grid, gridOf } from "../../src/research/data.ts";
import type { TargetTable } from "../../src/research/decide.ts";
import {
  comparable,
  compareEngines,
  replayThroughVenue,
} from "../../src/research/reconcile.ts";
import type { CostModel } from "../../src/research/types.ts";
import { candles, codeOf, fundingAt, market, noise } from "./helpers.ts";

const FREE: CostModel = {
  takerFee: 0,
  makerFee: 0,
  halfSpread: 0,
  impact: 0,
  funding: false,
};
const EXACT: Execution = {
  ...DEFAULT_EXECUTION,
  band: 0,
  maxParticipation: 1,
  capital: 1000,
};

function table(grid: Grid, rows: readonly (readonly number[])[]): TargetTable {
  return {
    symbols: grid.symbols.map((item) => item.symbol),
    from: 0,
    to: rows.length,
    values: Float64Array.from(rows.flat()),
  };
}

function run(
  grid: Grid,
  targets: TargetTable,
  costs: Partial<CostModel> = {},
  execution: Partial<Execution> = {},
): Backtest {
  return backtest(
    grid,
    targets,
    { ...FREE, ...costs },
    { ...EXACT, ...execution },
    { strategy: "hand", params: {} },
  );
}

function randomTargets(grid: Grid, prng: Prng, every: number): TargetTable {
  const width = grid.symbols.length;
  const values = new Float64Array(grid.length * width);
  for (let bar = 0; bar < grid.length; bar += 1) {
    for (let s = 0; s < width; s += 1) {
      values[bar * width + s] =
        bar % every === 0
          ? prng.between(-0.6, 0.6)
          : (values[(bar - 1) * width + s] as number);
    }
  }
  return {
    symbols: grid.symbols.map((item) => item.symbol),
    from: 0,
    to: grid.length,
    values,
  };
}

const total = (values: Float64Array): number =>
  values.reduce((product, value) => product * (1 + value), 1);

describe("the backtester, against answers worked out by hand", () => {
  // Opens: 100, 100, 110, 121. Closes: 100, 110, 121, 121.
  const grid = gridOf(market([candles("A", { close: [100, 110, 121, 121] })]));

  it("trades at the open after the decision and misses the bar that made it", () => {
    // Decided at the close of bar 1, after the move from 100 to 110. The
    // trade is at the open of bar 2, and bar 2 earns 10%.
    const result = run(grid, table(grid, [[0], [1], [1], [1]]));
    expect([...result.returns]).toEqual([0, 0, expect.closeTo(0.1, 12), 0]);
    expect(result.trades).toBe(1);
  });

  it("waits longer with a longer delay", () => {
    const targets = table(grid, [[1], [1], [1], [1]]);
    const now = run(grid, targets).returns;
    const later = run(grid, targets, {}, { delayBars: 2 }).returns;
    expect(total(now)).toBeCloseTo(1.21, 12);
    expect(total(later)).toBeCloseTo(1.1, 12);
    expect(codeOf(() => run(grid, targets, {}, { delayBars: 0 }))).toBe(
      "invalid-config",
    );
  });

  it("charges fee, spread, and the square root of the share of volume", () => {
    // 1000 of equity into a bar that trades 40 * 100: a share of 1/4.
    const thin = gridOf(
      market([candles("A", { close: [100, 100, 100], volume: [40, 40, 40] })]),
    );
    const { costs, turnover, participation } = run(
      thin,
      table(thin, [[1], [1], [1]]),
      { takerFee: 0.001, halfSpread: 0.002, impact: 0.01 },
      { band: 0.05 },
    );
    expect(participation[0]).toBeCloseTo(0.25, 12);
    expect(costs[1]).toBeCloseTo(0.001 + 0.002 + 0.01 * 0.5, 12);
    expect(turnover[1]).toBe(1);
    // The fee made the account smaller than the position, by less than the
    // band.
    expect(costs[2]).toBe(0);
  });

  it("takes only its share of the volume and does the rest later", () => {
    const thin = gridOf(
      market([
        candles("A", { close: [100, 100, 100, 100], volume: [5, 5, 5, 5] }),
      ]),
    );
    const { turnover } = run(
      thin,
      table(thin, [[1], [1], [1], [1]]),
      {},
      { maxParticipation: 0.8 },
    );
    expect([...turnover]).toEqual([0, 0.4, 0.4, expect.closeTo(0.2, 12)]);
  });

  it("pays funding on what is held when it is stamped", () => {
    const flat = (rows: readonly (readonly [number, number])[]) =>
      gridOf(
        market(
          [candles("A", { close: [100, 100, 100, 100] })],
          [fundingAt("A", rows)],
        ),
      );
    const costs = { funding: true };
    // A stamp at the open of bar 1 comes before the trade at that open.
    const before = flat([[1, 0.01]]);
    expect(
      total(run(before, table(before, [[1], [1], [1], [1]]), costs).returns),
    ).toBe(1);
    // One at the open of bar 2 meets the position. The long pays.
    const met = flat([[2, 0.01]]);
    const long = run(met, table(met, [[1], [1], [1], [1]]), costs, {
      band: 0.05,
    });
    expect(long.returns[2]).toBeCloseTo(-0.01, 12);
    expect(long.funding[2]).toBeCloseTo(0.01, 12);
    const short = run(met, table(met, [[-1], [-1], [-1], [-1]]), costs, {
      band: 0.05,
    });
    expect(short.returns[2]).toBeCloseTo(0.01, 12);
    // Funding inside a bar is that bar's, and without the switch nobody pays.
    const inside = flat([[2.5, 0.01]]);
    const targets = table(inside, [[1], [1], [1], [1]]);
    expect(run(inside, targets, costs).returns[2]).toBeCloseTo(-0.01, 12);
    expect(total(run(inside, targets).returns)).toBe(1);
  });

  it("scales all targets down together to the largest exposure", () => {
    const two = gridOf(
      market([
        candles("A", { close: [100, 100, 110] }),
        candles("B", { close: [100, 100, 100] }),
      ]),
    );
    const { returns, exposure } = run(
      two,
      table(two, [
        [3, -1],
        [3, -1],
        [3, -1],
      ]),
      {},
      { maxGross: 2 },
    );
    expect(exposure[1]).toBeCloseTo(2, 12);
    expect(returns[2]).toBeCloseTo(0.15, 12);
  });

  it("keeps a position through a hole and finds the move after it", () => {
    const holed = gridOf(
      market([
        candles("A", { close: [100, 100, 100, 120, 120], missing: [2] }),
        candles("B", { close: [1, 1, 1, 1, 1] }),
      ]),
    );
    const targets = table(holed, [
      [1, 0],
      [0.5, 0],
      [1, 0],
      [1, 0],
      [1, 0],
    ]);
    const result = run(holed, targets);
    // The trade to a half was due at the open of the missing bar.
    expect(result.blocked).toBe(1);
    expect(result.returns[2]).toBe(0);
    expect(total(result.returns)).toBeCloseTo(1.2, 12);
  });

  it("closes a symbol that is gone at its last price, with a fee", () => {
    const gone = gridOf(
      market([
        candles("A", { close: [100, 100, 50] }),
        candles("B", { close: [1, 1, 1, 1, 1, 1, 1] }),
      ]),
    );
    const rows = Array.from({ length: 7 }, () => [1, 0]);
    const result = run(
      gone,
      table(gone, rows),
      { takerFee: 0.01 },
      {
        staleBars: 2,
        band: 0.05,
      },
    );
    expect(result.settled).toEqual(["A"]);
    expect(total(result.returns)).toBeCloseTo(0.99 - 0.5 - 0.005, 12);
    expect(result.exposure[6]).toBe(0);
  });

  it("stops at zero and does not owe more than there was", () => {
    const crash = gridOf(
      market([candles("A", { close: [100, 100, 40, 400] })]),
    );
    const result = run(
      crash,
      table(crash, [[2], [2], [2], [2]]),
      {},
      { maxGross: 2 },
    );
    expect(result.ruined).toBe(true);
    expect(result.returns[2]).toBe(-1);
    expect(result.returns[3]).toBe(0);
    expect(total(result.returns)).toBe(0);
    expect(result.contributions[2]).toBeCloseTo(-1, 12);
  });
});

describe("the backtester, on any market", () => {
  const costs = {
    takerFee: 0.0005,
    halfSpread: 0.0003,
    impact: 0.01,
    funding: true,
  };

  it("adds up: net is gross less costs, and symbols add up to the whole", () => {
    for (let seed = 1; seed <= 20; seed += 1) {
      const grid = gridOf(noise(seed, 300));
      const targets = randomTargets(grid, new Prng(seed), 5);
      const result = run(grid, targets, costs, { capital: 1e6 });
      const width = grid.symbols.length;
      result.returns.forEach((value, row) => {
        const parts = result.contributions
          .subarray(row * width, (row + 1) * width)
          .reduce((a, b) => a + b, 0);
        expect(parts, `seed ${seed} row ${row}`).toBeCloseTo(value, 12);
        expect(
          (result.gross[row] as number) - (result.costs[row] as number),
          `seed ${seed} row ${row}`,
        ).toBeCloseTo(value, 12);
      });
    }
  });

  it("never does better with higher costs", () => {
    for (let seed = 1; seed <= 20; seed += 1) {
      const grid = gridOf(noise(seed, 300));
      const targets = randomTargets(grid, new Prng(seed), 5);
      const model = { ...FREE, ...costs };
      const once = total(run(grid, targets, model).returns);
      const twice = total(run(grid, targets, scaleCosts(model, 2)).returns);
      expect(twice, `seed ${seed}`).toBeLessThan(once);
    }
  });
});

describe("the backtester against the simulated exchange", () => {
  const model = {
    takerFee: 0.00045,
    makerFee: 0.00015,
    halfSpread: 0.0002,
    impact: 0,
    funding: true,
  };

  async function both(seed: number, changed: Partial<CostModel> = {}) {
    const grid = gridOf(noise(seed, 150));
    const targets = randomTargets(grid, new Prng(seed), 6);
    const { costs, execution } = comparable(model, {
      ...DEFAULT_EXECUTION,
      capital: 10_000,
    });
    const replay = await replayThroughVenue(grid, targets, costs, execution);
    const result = backtest(
      grid,
      targets,
      { ...costs, ...changed },
      execution,
      { strategy: "random", params: {} },
    );
    return compareEngines(replay, result);
  }

  it("agrees with it at every bar, within lots and ticks", async () => {
    for (const seed of [1, 2, 3]) {
      const found = await both(seed);
      expect(found.fills, `seed ${seed}`).toBeGreaterThan(50);
      expect(found.agrees, `seed ${seed}`).toBe(true);
      expect(found.largestGap).toBeLessThan(0.005);
    }
  });

  it("disagrees when one of the two charges something else", async () => {
    for (const changed of [
      { takerFee: 0.0015 },
      { halfSpread: 0.0015 },
      { takerFee: 0, halfSpread: 0 },
    ]) {
      const found = await both(1, changed);
      expect(found.agrees, JSON.stringify(changed)).toBe(false);
    }
  });

  it("finds funding paid with the wrong sign", async () => {
    const plain = noise(4, 150);
    const large = {
      ...plain,
      funding: new Map(
        [...plain.funding].map(([symbol, series]) => [
          symbol,
          { ...series, rate: series.rate.map(() => 0.0004) },
        ]),
      ),
    };
    const flipped = {
      ...large,
      funding: new Map(
        [...large.funding].map(([symbol, series]) => [
          symbol,
          { ...series, rate: series.rate.map((rate) => -rate) },
        ]),
      ),
    };
    const { costs, execution } = comparable(model, {
      ...DEFAULT_EXECUTION,
      capital: 10_000,
    });
    const grid = gridOf(large);
    const targets = {
      ...randomTargets(grid, new Prng(4), 6),
      values: new Float64Array(grid.length * 3).fill(0.3),
    };
    const replay = await replayThroughVenue(grid, targets, costs, execution);
    const label = { strategy: "long", params: {} };
    const right = backtest(grid, targets, costs, execution, label);
    const wrong = backtest(gridOf(flipped), targets, costs, execution, label);
    expect(compareEngines(replay, right).agrees).toBe(true);
    expect(compareEngines(replay, wrong).agrees).toBe(false);
  });
});
