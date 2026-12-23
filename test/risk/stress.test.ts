import { describe, expect, it } from "vitest";
import { fixed } from "../../src/base/fixed.ts";
import { Prng } from "../../src/base/prng.ts";
import {
  fractionalKelly,
  sizeOfShare,
  volatilityTarget,
} from "../../src/risk/sizing.ts";
import { CORRELATED, runStress, UNHEDGED } from "../../src/risk/stress.ts";
import { RiskModel } from "../../src/risk/var.ts";
import { config, DAY, START } from "./desk.ts";

describe("the stress scenarios", () => {
  const account = {
    equity: fixed(10_000),
    maintenance: fixed(200),
    positions: [
      { symbol: "BTC", size: fixed("0.2"), mark: fixed(50_000) },
      { symbol: "ETH", size: fixed(-2), mark: fixed(2500) },
    ],
  };
  const limits = {
    ...config(),
    scenarios: [
      { name: "fall", shocks: { BTC: -0.5, "*": -0.2 }, haircut: 0.1 },
      { name: "calm", shocks: {}, haircut: 0 },
    ],
  };
  const named = (name: string, model?: RiskModel) =>
    runStress(account, limits, model).find((item) => item.name === name);

  it("add up the moves and the cost of getting out", () => {
    // BTC: 10,000 loses 5,000, and 10% of the 5,000 that is left. ETH short:
    // 5,000 gains 1,000, and pays 10% of 4,000.
    const result = named("fall");
    expect(result?.bySymbol.BTC).toBeCloseTo(-5500, 9);
    expect(result?.bySymbol.ETH).toBeCloseTo(600, 9);
    expect(result?.result).toBeCloseTo(-4900, 9);
    expect(result?.equityAfter).toBeCloseTo(5100, 9);
    expect(result?.leverageAfter).toBeCloseTo(9000 / 5100, 9);
    expect(result?.liquidated).toBe(false);
    expect(named("calm")?.result).toBe(0);
  });

  it("move everything together, and then everything the wrong way", () => {
    // A quarter each without a history: down costs 2,500 and gives 1,250.
    expect(named(CORRELATED)?.result).toBeCloseTo(-1250, 9);
    expect(named(UNHEDGED)?.result).toBeCloseTo(-3750, 9);
    const prng = new Prng(5);
    const model = new RiskModel(
      {
        intervalMs: DAY,
        t: START,
        symbols: ["BTC", "ETH"],
        length: 400,
        returns: [0.02, 0.04].map((deviation) =>
          Float64Array.from({ length: 400 }, () => prng.normal(0, deviation)),
        ),
      },
      0.97,
    );
    const expected = -10_000 * model.alone("BTC") - 5000 * model.alone("ETH");
    expect(named(UNHEDGED, model)?.result).toBeCloseTo(expected, 6);
  });

  it("say when the account would not live through it", () => {
    const poor = { ...account, equity: fixed(3900) };
    const [fall] = runStress(poor, limits, undefined);
    expect(fall).toMatchObject({ liquidated: true });
    expect(fall?.leverageAfter).toBeUndefined();
  });
});

describe("proposals for a size", () => {
  it("aim at a volatility, up to a cap", () => {
    const share = (assetVolatility: number) =>
      volatilityTarget({ targetVolatility: 0.01, assetVolatility, cap: 1.5 });
    expect(share(0.04)).toBe(0.25);
    expect(share(0.0001)).toBe(1.5);
    expect(() => share(0)).toThrow("above zero");
    expect(() => share(Number.NaN)).toThrow("above zero");
  });

  it("take a fraction of Kelly, less when the mean is uncertain", () => {
    const stake = (observations: number, mean = 0.002) =>
      fractionalKelly({
        mean,
        deviation: 0.02,
        observations,
        fraction: 0.5,
        cap: 2,
      });
    // t = 0.1 * sqrt(100) = 1, so half of the estimate is believed.
    expect(stake(100).full).toBeCloseTo(5, 12);
    expect(stake(100).weight).toBeCloseTo(0.5, 12);
    expect(stake(100).share).toBeCloseTo(1.25, 12);
    expect(stake(100, -0.002).share).toBeCloseTo(-1.25, 12);
    expect(stake(1_000_000).share).toBe(2);
    expect(stake(4).share).toBeLessThan(stake(100).share);
    expect(stake(100, 0).share).toBe(0);
    expect(() => stake(1)).toThrow("observations");
  });

  it("lose less than the full stake when there is nothing to win", () => {
    // The mean is zero, and every estimate of it is an error.
    const prng = new Prng(21);
    let shrunk = 0;
    let full = 0;
    for (let round = 0; round < 2000; round += 1) {
      const mean = prng.normal(0, 0.02 / Math.sqrt(100));
      const stake = fractionalKelly({
        mean,
        deviation: 0.02,
        observations: 100,
        fraction: 1,
        cap: 1e9,
      });
      // Growth lost per period is half the square of stake times deviation.
      shrunk += (stake.share * 0.02) ** 2 / 2;
      full += (stake.full * 0.02) ** 2 / 2;
    }
    expect(shrunk / full).toBeLessThan(0.75);
  });

  it("round towards zero on the grid", () => {
    const btc = { sizeDecimals: 5 };
    const size = (share: number) =>
      sizeOfShare(btc, fixed(10_000), fixed(30_000), share);
    expect(size(0.5)).toBe(fixed("0.16666"));
    expect(size(-0.5)).toBe(fixed("-0.16666"));
    expect(size(0)).toBe(0n);
    expect(sizeOfShare(btc, fixed(-5), fixed(1), 1)).toBe(0n);
    expect(() => size(Number.NaN)).toThrow("share");
  });
});
