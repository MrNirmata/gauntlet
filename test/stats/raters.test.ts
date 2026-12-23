import { describe, expect, it } from "vitest";
import { Prng } from "../../src/base/index.ts";
import {
  brierScore,
  cohenKappa,
  crossTable,
  expectedCalibrationError,
  fleissKappa,
  type KappaWeights,
  krippendorffAlpha,
  Matrix,
  precisionRecall,
  reliabilityBins,
  rocAuc,
} from "../../src/stats/index.ts";
import { allNear, draws, frequency, load, near } from "./support.ts";

const known = load<{
  first: number[];
  second: number[];
  table: number[][];
  kappa: Record<KappaWeights, { value: number; standardError: number }>;
  fleissCounts: number[][];
  fleiss: number;
  scores: number[];
  outcomes: boolean[];
  auc: [number, number];
  averagePrecision: number;
  curve: [number[], number[]];
  brier: number;
  calibrationError: number;
}>("raters");

describe("agreement", () => {
  it("Cohen's kappa agrees with scikit-learn, its error with statsmodels", () => {
    const table = crossTable(known.first, known.second, [0, 1, 2, 3]);
    expect([...table.data]).toEqual(known.table.flat());
    for (const weights of ["none", "linear", "quadratic"] as const) {
      const kappa = cohenKappa(table, { weights });
      const reference = known.kappa[weights];
      near(kappa.value, reference.value, 1e-12, weights);
      near(kappa.standardError, reference.standardError, 1e-10, weights);
    }
  });

  it("Fleiss' kappa gives 0.210 on the textbook table", () => {
    const value = fleissKappa(Matrix.fromRows(known.fleissCounts));
    near(value, known.fleiss, 1e-12, "statsmodels");
    expect(value).toBeCloseTo(0.21, 3);
  });

  it("Krippendorff's alpha matches his worked example on every scale", () => {
    // Computing Krippendorff's Alpha-Reliability (2011): four observers,
    // twelve units, gaps.
    const none = undefined;
    const observers = [
      [1, 2, 3, 3, 2, 1, 4, 1, 2, none, none, none],
      [1, 2, 3, 3, 2, 2, 4, 1, 2, 5, none, 3],
      [none, 3, 3, 3, 2, 3, 4, 2, 2, 5, 1, none],
      [1, 2, 3, 3, 2, 4, 4, 1, 2, 5, 1, none],
    ];
    const units = Array.from({ length: 12 }, (_, unit) =>
      observers.map((ratings) => ratings[unit]),
    );
    expect(krippendorffAlpha(units, "nominal")).toBeCloseTo(0.743, 3);
    expect(krippendorffAlpha(units, "ordinal")).toBeCloseTo(0.815, 3);
    expect(krippendorffAlpha(units, "interval")).toBeCloseTo(0.849, 3);
    expect(krippendorffAlpha(units, "ratio")).toBeCloseTo(0.797, 3);
  });

  it("agreement that is not defined is refused and not called perfect", () => {
    const same = crossTable(["a", "a"], ["a", "a"], ["a", "b"]);
    expect(() => cohenKappa(same)).toThrow("not defined");
    expect(() => krippendorffAlpha([[1, 1]], "nominal")).toThrow("not defined");
    expect(() => crossTable(["c"], ["a"], ["a"])).toThrow("not one of");
    const uneven = Matrix.fromRows([
      [2, 1],
      [2, 2],
    ]);
    expect(() => fleissKappa(uneven)).toThrow("item 1 has 4");
  });
});

describe("classifiers and forecasts", () => {
  const { scores, outcomes } = known;

  it("AUC and its DeLong error agree with the pair by pair definition", () => {
    const auc = rocAuc(scores, outcomes);
    allNear([auc.value, auc.standardError], known.auc, 1e-12, "AUC");
  });

  it("the AUC interval covers, and is not a point under full separation", () => {
    const prng = new Prng(51);
    // Normal scores one deviation apart: the true area is the normal
    // distribution function at 1 / sqrt(2).
    const truth = 0.7602499389065233;
    const { share } = frequency(1500, () => {
      const labels = Array.from({ length: 80 }, (_, index) => index < 30);
      const values = labels.map((label) => prng.normal(label ? 1 : 0));
      const { low, high } = rocAuc(values, labels);
      return low <= truth && truth <= high;
    });
    expect(share).toBeGreaterThan(0.93);
    expect(share).toBeLessThan(0.97);
    const apart = rocAuc(
      [1, 2, 3, 4, 5, 6],
      [false, false, false, true, true, true],
    );
    expect([apart.value, apart.high]).toEqual([1, 1]);
    expect(apart.low).toBeGreaterThan(0.3);
    expect(apart.low).toBeLessThan(0.8);
  });

  it("precision and recall agree with scikit-learn at every threshold", () => {
    const { points, averagePrecision } = precisionRecall(scores, outcomes);
    near(averagePrecision, known.averagePrecision, 1e-12, "average precision");
    // scikit-learn stops once every positive is found.
    const [precision, recall] = known.curve;
    const kept = points.slice(0, precision.length);
    allNear(
      kept.map((point) => point.precision),
      precision,
      1e-12,
      "precision",
    );
    allNear(
      kept.map((point) => point.recall),
      recall,
      1e-12,
      "recall",
    );
  });

  it("the Brier parts add up, and binning leaves nothing for whole tenths", () => {
    const brier = brierScore(scores, outcomes);
    near(brier.score, known.brier, 1e-12, "Brier");
    const tenths = scores.map((score) => Math.round(score * 10) / 10);
    const parts = brierScore(tenths, outcomes, { bins: 40 });
    expect(Math.abs(parts.withinBin)).toBeLessThan(1e-14);
    expect(parts.reliability).toBeGreaterThan(0);
    // Forecasting the base rate has no resolution and no error in it.
    const base = outcomes.filter(Boolean).length / outcomes.length;
    const flat = brierScore(
      scores.map(() => base),
      outcomes,
    );
    near(flat.score, flat.uncertainty, 1e-12, "base rate");
    expect(flat.resolution).toBe(0);
  });

  it("calibration error agrees with its definition, and calibrated scores 0", () => {
    const error = expectedCalibrationError(scores, outcomes);
    near(error, known.calibrationError, 1e-12, "ECE");
    const exact = expectedCalibrationError(
      [0.25, 0.25, 0.25, 0.25],
      [true, false, false, false],
    );
    expect(exact).toBe(0);
  });

  it("bins of equal count keep equal forecasts together", () => {
    const prng = new Prng(52);
    const forecasts = draws(200, () => prng.int(12) / 11);
    const labels = [...forecasts].map((p) => prng.chance(p));
    const bins = reliabilityBins(forecasts, labels, {
      bins: 4,
      by: "equal-count",
    });
    expect(bins.reduce((sum, bin) => sum + bin.count, 0)).toBe(200);
    const values = new Set(forecasts);
    const total = [...values].filter((value) =>
      bins.some((bin) => bin.meanForecast === value),
    ).length;
    expect(total).toBeLessThan(values.size);
    const means = bins.map((bin) => bin.meanForecast);
    expect([...means].sort((a, b) => a - b)).toEqual(means);
  });

  it("inputs that do not line up are refused", () => {
    expect(() => brierScore([1.2], [true])).toThrow("not a probability");
    expect(() => rocAuc([1, 2], [true])).toThrow("2 scores for 1");
    expect(() => rocAuc([1, 2], [true, true])).toThrow("0 negatives");
    expect(() => precisionRecall([1], [false])).toThrow("no positives");
  });
});
