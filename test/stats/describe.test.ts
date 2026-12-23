import { describe, expect, it } from "vitest";
import { Prng } from "../../src/base/index.ts";
import {
  alphaOfHalfLife,
  autocorrelations,
  type CovarianceKind,
  cholesky,
  coefficientInterval,
  correlation,
  covariance,
  eigenSymmetric,
  ewma,
  jarqueBera,
  Matrix,
  Moments,
  ols,
  qr,
  quantile,
  rank,
  solve,
  solveCholesky,
  spearman,
} from "../../src/stats/index.ts";
import { allNear, draws, load, near } from "./support.ts";

const known = load<{
  x: number[];
  y: number[];
  mean: number;
  variance: number;
  skewness: number;
  kurtosis: number;
  quantiles: [number, number][];
  covariance: number;
  correlation: number;
  spearman: number;
  ewma: number[];
  autocorrelations: number[];
  jarqueBera: number[];
}>("describe");

const fitted = load<{
  x: number[][];
  y: number[];
  coefficients: number[];
  rSquared: number;
  logLikelihood: number;
  kinds: Record<string, { standardErrors: number[]; pValues: number[] }>;
  spd: number[][];
  eigenvalues: number[];
  right: number[];
  solution: number[];
}>("regression");

describe("description", () => {
  it("moments, quantiles and correlations agree with numpy and scipy", () => {
    const moments = Moments.of(known.x);
    near(moments.mean, known.mean, 1e-13, "mean");
    near(moments.variance, known.variance, 1e-13, "variance");
    near(moments.skewness, known.skewness, 1e-11, "skewness");
    near(moments.kurtosis, known.kurtosis, 1e-11, "kurtosis");
    for (const [p, value] of known.quantiles) {
      near(quantile(known.x, p), value, 1e-13, `quantile ${p}`);
    }
    near(covariance(known.x, known.y), known.covariance, 1e-12, "covariance");
    near(correlation(known.x, known.y), known.correlation, 1e-12, "r");
    const whole = (values: number[]) =>
      values.map((value) => {
        // numpy rounds halves to even.
        const low = Math.floor(value);
        if (value - low !== 0.5) return Math.round(value);
        return low % 2 === 0 ? low : low + 1;
      });
    near(
      spearman(whole(known.x), whole(known.y)),
      known.spearman,
      1e-12,
      "spearman",
    );
    allNear(ewma(known.x, 0.2), known.ewma, 1e-12, "ewma");
    allNear(autocorrelations(known.x, 6), known.autocorrelations, 1e-11, "acf");
    const { statistic, pValue } = jarqueBera(known.x);
    allNear([statistic, pValue], known.jarqueBera, 1e-11, "Jarque-Bera");
  });

  it("moments merged from any split equal one pass over the whole", () => {
    const prng = new Prng(11);
    for (let round = 0; round < 50; round += 1) {
      const values = draws(2 + prng.int(40), () => 1e6 + prng.exponential());
      const cut = prng.int(values.length + 1);
      const merged = Moments.of(values.subarray(0, cut)).merge(
        Moments.of(values.subarray(cut)),
      );
      const whole = Moments.of(values);
      const label = `round ${round}, cut ${cut}`;
      expect(merged.count).toBe(whole.count);
      expect(merged.min).toBe(whole.min);
      near(merged.mean, whole.mean, 1e-14, label);
      near(merged.variance, whole.variance, 1e-8, label);
      expect(merged.skewness, label).toBeCloseTo(whole.skewness, 6);
      expect(merged.kurtosis, label).toBeCloseTo(whole.kurtosis, 6);
    }
  });

  it("a large offset does not eat the variance", () => {
    const { variance } = Moments.of([1e9 + 4, 1e9 + 7, 1e9 + 13, 1e9 + 16]);
    expect(variance).toBe(30);
  });

  it("tied values share the mean of their ranks", () => {
    const { ranks, tieTerm } = rank([5, 1, 5, 2, 5, 1]);
    expect([...ranks]).toEqual([5, 1.5, 5, 3, 5, 1.5]);
    expect(tieTerm).toBe(27 - 3 + (8 - 2));
  });

  it("a half-life means what it says", () => {
    const alpha = alphaOfHalfLife(10);
    expect((1 - alpha) ** 10).toBeCloseTo(0.5, 14);
  });

  it("what is not defined throws and does not return NaN", () => {
    expect(() => Moments.of([3, 3, 3]).skewness).toThrow("the same");
    expect(() => Moments.of([3]).variance).toThrow("needs 2");
    expect(() => correlation([1, 1], [1, 2])).toThrow("constant");
    expect(() => Moments.of([1, Number.NaN])).toThrow("not a finite");
    expect(() => quantile([], 0.5)).toThrow("at least 1");
  });
});

describe("linear algebra", () => {
  const spd = Matrix.fromRows(fitted.spd);

  it("both solvers and the eigenvalues agree with LAPACK", () => {
    allNear(solve(spd, fitted.right), fitted.solution, 1e-10, "LU");
    const byCholesky = solveCholesky(cholesky(spd), fitted.right);
    allNear(byCholesky, fitted.solution, 1e-10, "Cholesky");
    allNear(eigenSymmetric(spd).values, fitted.eigenvalues, 1e-11, "eigen");
  });

  it("factors multiply back to the matrix they came from", () => {
    const prng = new Prng(12);
    for (let round = 0; round < 40; round += 1) {
      const columns = 1 + prng.int(6);
      const rows = columns + prng.int(5);
      const a = new Matrix(
        rows,
        columns,
        draws(rows * columns, () => prng.normal()),
      );
      const same = (left: Matrix, right: Matrix, what: string): void => {
        const gap = left.data.map((value, index) =>
          Math.abs(value - (right.data[index] as number)),
        );
        expect(Math.max(...gap), `${what}, round ${round}`).toBeLessThan(1e-12);
      };
      const { q, r } = qr(a);
      same(q.multiply(r), a, "QR");
      same(q.transpose().multiply(q), Matrix.identity(columns), "Q'Q");
      const gram = a.transpose().multiply(a);
      const { values, vectors } = eigenSymmetric(gram);
      const scaled = Matrix.fromRows(
        [...values].map((value, k) => vectors.column(k).map((v) => v * value)),
      );
      same(vectors.multiply(scaled), gram, "eigen");
      same(
        vectors.transpose().multiply(vectors),
        Matrix.identity(columns),
        "V'V",
      );
    }
  });

  it("a matrix that cannot be factored is refused", () => {
    const flat = Matrix.fromRows([
      [1, 2],
      [2, 4],
    ]);
    expect(() => cholesky(flat)).toThrow("not positive definite");
    expect(() => solve(flat, [1, 2])).toThrow("singular");
    expect(() =>
      eigenSymmetric(
        Matrix.fromRows([
          [1, 2],
          [3, 4],
        ]),
      ),
    ).toThrow("not symmetric");
    expect(() => Matrix.fromRows([[1, 2], [3]])).toThrow("row 1");
  });
});

describe("least squares", () => {
  const x = Matrix.fromRows(fitted.x);

  it("every kind of standard error agrees with statsmodels", () => {
    const kinds: [string, CovarianceKind][] = [
      ["classic", "classic"],
      ["hc0", "hc0"],
      ["hc1", "hc1"],
      ["hc2", "hc2"],
      ["hc3", "hc3"],
      ["hac", { hacLag: 4 }],
    ];
    for (const [name, kind] of kinds) {
      const fit = ols(x, fitted.y, kind);
      const reference = fitted.kinds[name];
      allNear(fit.coefficients, fitted.coefficients, 1e-11, "coefficients");
      allNear(
        fit.standardErrors,
        reference?.standardErrors ?? [],
        1e-11,
        `${name} errors`,
      );
      allNear(fit.pValues, reference?.pValues ?? [], 1e-9, `${name} p`);
      near(fit.rSquared, fitted.rSquared, 1e-11, "R squared");
      near(fit.logLikelihood, fitted.logLikelihood, 1e-12, "likelihood");
    }
  });

  it("the interval of a coefficient ends where its test turns", () => {
    const fit = ols(x, fitted.y);
    const p = fit.pValues[1] as number;
    const { low, high } = coefficientInterval(fit, 1, 1 - p);
    expect(Math.min(Math.abs(low), Math.abs(high))).toBeCloseTo(0, 6);
  });

  it("columns that repeat one another are refused by name", () => {
    const twice = Matrix.fromColumns([
      [1, 1, 1, 1],
      [1, 2, 3, 4],
      [3, 5, 7, 9],
    ]);
    expect(() => ols(twice, [1, 2, 3, 5])).toThrow("column 2");
  });
});
