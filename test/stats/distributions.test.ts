import { describe, expect, it } from "vitest";
import {
  betaDistribution,
  binomial,
  chiSquare,
  type Distribution,
  erf,
  erfc,
  fisherF,
  incompleteBeta,
  incompleteGamma,
  logBeta,
  logGamma,
  normal,
  normalCdf,
  normalQuantile,
  normalSf,
  poisson,
  studentT,
} from "../../src/stats/index.ts";
import { load, near } from "./support.ts";

type Rows = readonly (readonly number[])[];
const special = load<Record<string, Rows>>("special");
const known = load<{
  tSf: Rows;
  fSf: Rows;
  chiSquareSf: Rows;
  binomial: Rows;
  poisson: Rows;
  quantiles: {
    name: string;
    shape: number[];
    p: number[];
    quantile: number[];
    upperQuantile: number[];
    pdf: number;
  }[];
}>("distributions");

const rows = <Name extends string>(table: Record<Name, Rows>, name: Name) =>
  table[name] as readonly [number, number, number, number, number][];

describe("special functions against 60-digit values", () => {
  it("log gamma keeps its digits near its zeros at 1 and 2 and at 1e12", () => {
    for (const [x, value] of rows(special, "logGamma")) {
      near(logGamma(x), value, 5e-15, `logGamma(${x})`);
    }
  });

  it("log beta does not cancel for large arguments", () => {
    for (const [a, b, value] of rows(special, "logBeta")) {
      near(logBeta(a, b), value, 5e-15, `logBeta(${a}, ${b})`);
    }
  });

  it("erf and erfc are right to the last digits, 1e-295 included", () => {
    for (const [x, value, rest] of rows(special, "erf")) {
      near(erf(x), value, 2e-15, `erf(${x})`);
      near(erfc(x), rest, 2e-15, `erfc(${x})`);
    }
  });

  it("the normal tail and its inverse are right out to 1e-307", () => {
    for (const [z, value] of rows(special, "normalSf")) {
      near(normalSf(z), value, 2e-15, `normalSf(${z})`);
      near(normalCdf(-z), value, 2e-15, `normalCdf(${-z})`);
    }
    for (const [p, value] of rows(special, "normalQuantile")) {
      near(normalQuantile(p), value, 2e-15, `normalQuantile(${p})`);
    }
  });

  it("both tails of the incomplete beta and gamma functions are right", () => {
    for (const [a, b, x, lower, upper] of rows(special, "incompleteBeta")) {
      const tails = incompleteBeta(a, b, x);
      near(tails.lower, lower, 1e-13, `I(${a}, ${b}, ${x})`);
      near(tails.upper, upper, 1e-13, `1 - I(${a}, ${b}, ${x})`);
    }
    for (const [a, x, lower, upper] of rows(special, "incompleteGamma")) {
      const tails = incompleteGamma(a, x);
      near(tails.lower, lower, 1e-13, `P(${a}, ${x})`);
      near(tails.upper, upper, 1e-13, `Q(${a}, ${x})`);
    }
  });
});

describe("distributions", () => {
  it("tails agree with 60-digit values, a million degrees of freedom too", () => {
    for (const [n, x, value] of rows(known, "tSf")) {
      near(studentT(n).sf(x), value, 1e-13, `t(${n}) at ${x}`);
      near(studentT(n).cdf(-x), value, 1e-13, `t(${n}) at ${-x}`);
    }
    for (const [a, b, x, value] of rows(known, "fSf")) {
      near(fisherF(a, b).sf(x), value, 1e-13, `F(${a}, ${b}) at ${x}`);
    }
    for (const [n, x, value] of rows(known, "chiSquareSf")) {
      near(chiSquare(n).sf(x), value, 1e-13, `chi-square(${n}) at ${x}`);
    }
  });

  it("binomial and Poisson mass and tails agree with exact sums", () => {
    for (const row of known.binomial) {
      const [n, p, k, mass, cdf, sf] = row as [
        number,
        number,
        number,
        number,
        number,
        number,
      ];
      const d = binomial(n, p);
      near(d.pmf(k), mass, 1e-13, `mass(${row})`);
      near(d.cdf(k), cdf, 1e-13, `cdf(${row})`);
      near(d.sf(k), sf, 1e-13, `sf(${row})`);
    }
    for (const [mean, k, mass, cdf, sf] of rows(known, "poisson")) {
      const d = poisson(mean);
      near(d.pmf(k), mass, 1e-12, `mass(${mean}, ${k})`);
      near(d.cdf(k), cdf, 1e-12, `cdf(${mean}, ${k})`);
      near(d.sf(k), sf, 1e-12, `sf(${mean}, ${k})`);
    }
  });

  const make: Record<string, (shape: number[]) => Distribution> = {
    t: ([n]) => studentT(n as number),
    chiSquare: ([n]) => chiSquare(n as number),
    f: ([a, b]) => fisherF(a as number, b as number),
    beta: ([a, b]) => betaDistribution(a as number, b as number),
  };

  it("quantiles agree with roots found in 60-digit arithmetic", () => {
    for (const row of known.quantiles) {
      const d = (make[row.name] as (shape: number[]) => Distribution)(
        row.shape,
      );
      const label = `${row.name}(${row.shape})`;
      row.p.forEach((p, index) => {
        const low = row.quantile[index] as number;
        const high = row.upperQuantile[index] as number;
        near(d.quantile(p), low, 1e-12, `${label} quantile ${p}`);
        near(d.upperQuantile(p), high, 1e-12, `${label} upper ${p}`);
      });
      near(d.pdf(d.quantile(0.3)), row.pdf, 1e-9, `${label} density`);
    }
  });

  it("a quantile put back into its tail gives the probability it came from", () => {
    const all: [string, Distribution][] = [
      ["normal", normal(3, 2)],
      ["t", studentT(2.5)],
      ["t", studentT(1e6)],
      ["chi-square", chiSquare(1)],
      ["chi-square", chiSquare(50)],
      ["F", fisherF(3, 7)],
      ["beta", betaDistribution(30, 40)],
    ];
    for (const [name, d] of all) {
      for (const p of [1e-60, 1e-12, 0.01, 0.4, 0.5, 0.77, 0.999]) {
        near(d.sf(d.upperQuantile(p)), p, 1e-11, `${name} sf ${p}`);
        near(d.cdf(d.quantile(p)), p, 1e-11, `${name} cdf ${p}`);
      }
      expect(d.quantile(0)).toBeLessThanOrEqual(0);
      expect(d.upperQuantile(0)).toBeGreaterThanOrEqual(1);
    }
  });

  it("a discrete quantile is the smallest value that reaches the level", () => {
    for (const d of [binomial(37, 0.21), binomial(5, 1), poisson(8.4)]) {
      for (const p of [0, 1e-9, 0.02, 0.5, 0.93, 1 - 1e-9]) {
        const k = d.quantile(p);
        expect(d.cdf(k)).toBeGreaterThanOrEqual(p);
        if (k > 0) expect(d.cdf(k - 1)).toBeLessThan(p);
      }
    }
  });

  it("the ends of the support are handled and not NaN", () => {
    expect(studentT(4).sf(Infinity)).toBe(0);
    expect(studentT(4).cdf(-Infinity)).toBe(0);
    expect(studentT(4).sf(0)).toBe(0.5);
    expect(studentT(4).quantile(0.5)).toBe(0);
    expect(studentT(4).pdf(0)).toBeCloseTo(0.375, 14);
    expect(chiSquare(3).sf(-1)).toBe(1);
    expect(fisherF(3, 4).sf(Infinity)).toBe(0);
    expect(betaDistribution(2, 3).cdf(1.5)).toBe(1);
    expect(binomial(5, 0).pmf(0)).toBe(1);
    expect(binomial(0, 0.5).cdf(0)).toBe(1);
    expect(poisson(0).sf(0)).toBe(0);
  });

  it("arguments with no meaning are refused", () => {
    expect(() => studentT(0)).toThrow("has to be positive");
    const all = [studentT(3), fisherF(2, 3), chiSquare(2), normal()];
    for (const d of [...all, betaDistribution(2, 3)]) {
      expect(() => d.sf(Number.NaN)).toThrow();
      expect(d.pdf(Number.NaN)).toBeNaN();
    }
    expect(() => normalQuantile(1.1)).toThrow("not a probability");
    expect(() => binomial(3.5, 0.5)).toThrow("whole number");
    expect(() => incompleteBeta(1, 1, 1.2)).toThrow("not in [0, 1]");
  });
});
