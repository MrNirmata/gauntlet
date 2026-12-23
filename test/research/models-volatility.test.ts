import { describe, expect, it } from "vitest";
import { Prng } from "../../src/base/prng.ts";
import { againstNaive, qlike } from "../../src/research/models/model.ts";
import {
  goldenSection,
  minimize,
  withGradient,
} from "../../src/research/models/optimise.ts";
import {
  EwmaVariance,
  GarchVariance,
  garchObjective,
  HarVariance,
} from "../../src/research/models/volatility.ts";
import { codeOf } from "./helpers.ts";

function garchPath(
  seed: number,
  length: number,
  { omega, alpha, beta }: { omega: number; alpha: number; beta: number },
) {
  const prng = new Prng(seed);
  let h = omega / (1 - alpha - beta);
  const variances = new Float64Array(length);
  const returns = new Float64Array(length);
  for (let t = 0; t < length; t += 1) {
    variances[t] = h;
    returns[t] = prng.normal(0, Math.sqrt(h));
    h = omega + alpha * (returns[t] as number) ** 2 + beta * h;
  }
  return { returns, variances };
}

const TRUTH = { omega: 2e-6, alpha: 0.1, beta: 0.85 };

describe("the optimiser", () => {
  it("finds the bottom of the valley of Rosenbrock", () => {
    const found = minimize(
      (x) => {
        const [a = 0, b = 0] = x;
        return {
          value: (1 - a) ** 2 + 100 * (b - a * a) ** 2,
          gradient: Float64Array.from([
            -2 * (1 - a) - 400 * a * (b - a * a),
            200 * (b - a * a),
          ]),
        };
      },
      [-1.2, 1],
    );
    expect(found.converged).toBe(true);
    expect(found.x[0]).toBeCloseTo(1, 5);
    expect(found.x[1]).toBeCloseTo(1, 5);
  });

  it("solves a badly scaled quadratic, and backs off from where there is no value", () => {
    const quadratic = minimize(
      withGradient((x) => (x[0] as number) ** 2 + 1e4 * (x[1] as number) ** 2),
      [3, 1],
    );
    expect(Math.abs(quadratic.x[0] as number)).toBeLessThan(1e-4);
    // -log x + x has its lowest point at 1 and is NaN below 0.
    const log = minimize(
      withGradient((x) => (x[0] as number) - Math.log(x[0] as number)),
      [0.01],
    );
    expect(log.x[0]).toBeCloseTo(1, 4);
    expect(
      codeOf(() =>
        minimize(
          withGradient(() => Number.NaN),
          [1],
        ),
      ),
    ).toBe("invalid-argument");
  });

  it("finds a minimum on a line without a derivative", () => {
    expect(goldenSection((x) => Math.abs(x - 0.3), 0, 1)).toBeCloseTo(0.3, 5);
  });
});

describe("GARCH(1,1)", () => {
  it("has the gradient that differences give", () => {
    const { returns } = garchPath(1, 500, TRUTH);
    const objective = garchObjective(returns.map((value) => value * 150));
    for (const at of [
      [-3, 2, -2],
      [-1, 0.5, 0],
      [-5, 4, -3],
    ]) {
      const x = Float64Array.from(at);
      const { gradient } = objective(x);
      const numeric = withGradient((y) => objective(y).value, 1e-6)(x).gradient;
      gradient.forEach((value, i) => {
        expect(value, `${at} ${i}`).toBeCloseTo(numeric[i] as number, 6);
      });
    }
  });

  it("recovers the parameters that made the data", () => {
    const { returns } = garchPath(2, 20_000, TRUTH);
    const model = GarchVariance.fit(returns);
    // About three standard errors of an estimate from 20000 values.
    expect(Math.abs(model.alpha - TRUTH.alpha)).toBeLessThan(0.02);
    expect(Math.abs(model.beta - TRUTH.beta)).toBeLessThan(0.03);
    const level = model.omega / (1 - model.alpha - model.beta);
    expect(level / (TRUTH.omega / 0.05)).toBeGreaterThan(0.85);
    expect(level / (TRUTH.omega / 0.05)).toBeLessThan(1.15);
  });

  it("forecasts the mean of the recursion over the horizon", () => {
    const { returns } = garchPath(3, 400, TRUTH);
    const model = GarchVariance.fit(returns);
    let h = model.start;
    for (const value of returns) {
      h =
        model.omega + model.alpha * (value - model.mean) ** 2 + model.beta * h;
    }
    let sum = 0;
    for (let step = 0; step < 24; step += 1) {
      sum += h;
      h = model.omega + (model.alpha + model.beta) * h;
    }
    expect(model.forecast(returns, 24) / (sum / 24)).toBeCloseTo(1, 10);
  });
});

describe("the other volatility models", () => {
  it("HAR finds the line that made the data", () => {
    const prng = new Prng(5);
    const values: number[] = Array.from({ length: 22 }, () => 1);
    const last = (n: number): number =>
      values.slice(-n).reduce((a, b) => a + b, 0) / n;
    for (let t = 0; t < 30_000; t += 1) {
      const next = 0.1 + 0.4 * last(1) + 0.3 * last(5) + 0.2 * last(22);
      values.push(next * (1 + prng.between(-0.3, 0.3)));
    }
    const model = HarVariance.fit(Float64Array.from(values), {
      windows: [1, 5, 22],
      horizon: 1,
    });
    [0.1, 0.4, 0.3, 0.2].forEach((value, i) => {
      expect(Math.abs((model.coefficients[i] as number) - value)).toBeLessThan(
        0.05,
      );
    });
  });

  it("HAR does not forecast outside what it was fitted on", () => {
    const prng = new Prng(6);
    const values = Float64Array.from({ length: 500 }, () => prng.between(1, 2));
    const model = HarVariance.fit(values, { windows: [1, 5], horizon: 2 });
    const wild = Float64Array.from([1, 1, 1, 1, 1e6]);
    expect(model.forecast(wild)).toBeLessThanOrEqual(2);
    expect(model.forecast(wild)).toBeGreaterThanOrEqual(1);
    expect(codeOf(() => model.forecast(wild, 3))).toBe("invalid-argument");
  });

  it("EWMA weighs squares by their age", () => {
    const { returns } = garchPath(7, 300, TRUTH);
    const model = EwmaVariance.fit(returns);
    let expected = model.start * model.decay ** returns.length;
    returns.forEach((value, t) => {
      const age = returns.length - 1 - t;
      expected += (1 - model.decay) * model.decay ** age * value ** 2;
    });
    expect(model.forecast(returns) / expected).toBeCloseTo(1, 10);
  });

  it("all three beat the naive forecast out of sample where volatility clusters", () => {
    const horizon = 5;
    const { returns, variances } = garchPath(8, 6000, TRUTH);
    const squares = returns.map((value) => value ** 2);
    const known = returns.slice(0, 3000);
    const models = {
      garch: GarchVariance.fit(known),
      ewma: EwmaVariance.fit(known),
      har: HarVariance.fit(squares.slice(0, 3000), {
        windows: [5, 25, 100],
        horizon,
      }),
    };
    const average = (values: Float64Array): number =>
      values.reduce((a, b) => a + b, 0) / values.length;
    const losses = { garch: [], ewma: [], har: [] } as Record<string, number[]>;
    const naive: number[] = [];
    for (let at = 3000; at + horizon <= 6000; at += horizon) {
      const truth = average(variances.subarray(at, at + horizon));
      naive.push(qlike(truth, average(squares.subarray(at - horizon, at))));
      for (const [name, model] of Object.entries(models)) {
        const past = (name === "har" ? squares : returns).subarray(0, at);
        losses[name]?.push(qlike(truth, model.forecast(past, horizon)));
      }
    }
    for (const [name, loss] of Object.entries(losses)) {
      const found = againstNaive(naive, loss);
      expect(found.beatsNaive, name).toBe(true);
      expect(found.modelLoss, name).toBeLessThan(found.naiveLoss / 2);
    }
    // The naive forecast does not beat itself.
    expect(
      againstNaive(
        naive,
        naive.map((v, i) => v + (i % 2 ? 0.01 : -0.01)),
      ).beatsNaive,
    ).toBe(false);
  });

  it("load as they were saved, and not after an edit", () => {
    const { returns } = garchPath(9, 500, TRUTH);
    const squares = returns.map((value) => value ** 2);
    const har = HarVariance.fit(squares, { windows: [1, 5], horizon: 3 });
    const garch = GarchVariance.fit(returns);
    const ewma = EwmaVariance.fit(returns);
    const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
    expect(HarVariance.load(copy(har.save())).forecast(squares)).toBe(
      har.forecast(squares),
    );
    expect(GarchVariance.load(copy(garch.save())).forecast(returns, 4)).toBe(
      garch.forecast(returns, 4),
    );
    expect(EwmaVariance.load(copy(ewma.save())).forecast(returns)).toBe(
      ewma.forecast(returns),
    );
    const saved = garch.save();
    const edited = { ...saved, state: { ...saved.state, alpha: 0.5 } };
    expect(codeOf(() => GarchVariance.load(edited))).toBe("corrupt");
    expect(codeOf(() => EwmaVariance.load(saved))).toBe("invalid-argument");
    expect(GarchVariance.fit(returns).save().digest).toBe(saved.digest);
  });
});

describe("QLIKE", () => {
  it("is zero for the truth and worse below it than above", () => {
    expect(qlike(2, 2)).toBe(0);
    expect(qlike(2, 1)).toBeCloseTo(1 - Math.log(2), 12);
    expect(qlike(2, 1)).toBeGreaterThan(qlike(2, 4));
    expect(codeOf(() => qlike(0, 1))).toBe("invalid-argument");
  });
});
