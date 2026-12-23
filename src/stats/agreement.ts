import { invalid, openUnit, wholeNumber } from "./check.ts";
import { Matrix } from "./matrix.ts";
import { normalQuantile } from "./special.ts";
import type { Estimate } from "./types.ts";

// counts[i][j]: items the first rater put in category i and the second in j.
export function crossTable<T>(
  first: readonly T[],
  second: readonly T[],
  categories: readonly T[],
): Matrix {
  if (first.length !== second.length) {
    throw invalid(`${first.length} ratings against ${second.length}`);
  }
  const places = new Map(
    categories.map((category, index) => [category, index]),
  );
  const table = new Matrix(categories.length, categories.length);
  first.forEach((rating, index) => {
    const row = places.get(rating);
    const column = places.get(second[index] as T);
    if (row === undefined || column === undefined) {
      throw invalid(`rating ${index} is not one of the categories`);
    }
    table.set(row, column, table.get(row, column) + 1);
  });
  return table;
}

export type KappaWeights = "none" | "linear" | "quadratic";

// Agreement of two raters beyond what their marginal rates give by chance.
// The weights are for ordered categories: a miss by one costs less than a
// miss by three. The interval uses the large-sample variance of Fleiss, Cohen
// and Everitt (1969). When nearly every item is in one category kappa is low
// even for raters who almost always agree, so read it next to the table.
export function cohenKappa(
  table: Matrix,
  options: { readonly weights?: KappaWeights; readonly level?: number } = {},
): Estimate & { readonly standardError: number } {
  const size = table.rows;
  if (table.columns !== size) throw invalid("the table is not square");
  const level = openUnit(options.level ?? 0.95, "level");
  let n = 0;
  for (const count of table.data) n += wholeNumber(count, "a count");
  if (n === 0) throw invalid("the table is empty");
  const kind = options.weights ?? "none";
  const weight = (i: number, j: number): number => {
    if (kind === "none") return i === j ? 1 : 0;
    const share = Math.abs(i - j) / Math.max(1, size - 1);
    return 1 - (kind === "linear" ? share : share * share);
  };
  const p = (i: number, j: number): number => table.get(i, j) / n;
  const cells = Array.from({ length: size * size }, (_, index) => ({
    i: Math.floor(index / size),
    j: index % size,
  }));
  const rows = new Float64Array(size);
  const columns = new Float64Array(size);
  for (const { i, j } of cells) {
    rows[i] = (rows[i] as number) + p(i, j);
    columns[j] = (columns[j] as number) + p(i, j);
  }
  let observed = 0;
  let expected = 0;
  const rowWeight = new Float64Array(size);
  const columnWeight = new Float64Array(size);
  for (const { i, j } of cells) {
    const w = weight(i, j);
    observed += w * p(i, j);
    expected += w * (rows[i] as number) * (columns[j] as number);
    rowWeight[i] = (rowWeight[i] as number) + w * (columns[j] as number);
    columnWeight[j] = (columnWeight[j] as number) + w * (rows[i] as number);
  }
  const room = 1 - expected;
  if (!(room > 1e-15)) {
    throw invalid("both raters used one category, so kappa is not defined");
  }
  let sum = 0;
  for (const { i, j } of cells) {
    const chance = (rowWeight[i] as number) + (columnWeight[j] as number);
    sum += p(i, j) * (weight(i, j) * room - chance * (1 - observed)) ** 2;
  }
  const centre = observed * expected - 2 * expected + observed;
  const standardError =
    Math.sqrt(Math.max(0, sum - centre * centre) / n) / (room * room);
  const value = (observed - expected) / room;
  const reach = -normalQuantile((1 - level) / 2) * standardError;
  return {
    value,
    low: Math.max(-1, value - reach),
    high: Math.min(1, value + reach),
    level,
    n,
    standardError,
  };
}

// counts has one row per item and one column per category. Every item needs
// the same number of raters, and they may be different people each time. With
// gaps, use krippendorffAlpha.
export function fleissKappa(counts: Matrix): number {
  const items = counts.rows;
  let raters = 0;
  for (let k = 0; k < counts.columns; k += 1) {
    raters += wholeNumber(counts.get(0, k), "a count");
  }
  if (raters < 2) throw invalid("agreement needs at least two raters");
  const totals = new Float64Array(counts.columns);
  let agreement = 0;
  for (let item = 0; item < items; item += 1) {
    let sum = 0;
    let squares = 0;
    for (let k = 0; k < counts.columns; k += 1) {
      const count = wholeNumber(counts.get(item, k), "a count");
      sum += count;
      squares += count * count;
      totals[k] = (totals[k] as number) + count;
    }
    if (sum !== raters) {
      throw invalid(`item ${item} has ${sum} ratings and item 0 has ${raters}`);
    }
    agreement += (squares - raters) / (raters * (raters - 1));
  }
  let chance = 0;
  for (const total of totals) chance += (total / (items * raters)) ** 2;
  if (!(1 - chance > 1e-15)) {
    throw invalid("every rating is the same, so kappa is not defined");
  }
  return (agreement / items - chance) / (1 - chance);
}

export type AlphaMetric = "nominal" | "ordinal" | "interval" | "ratio";

// Krippendorff's alpha. A unit is one thing that was rated, with one entry
// per rater and undefined where a rater skipped it. Units with fewer than two
// ratings are left out. Categories of a nominal scale are numbers here too:
// any distinct ones will do.
export function krippendorffAlpha(
  units: readonly (readonly (number | undefined)[])[],
  metric: AlphaMetric,
): number {
  const kept = units
    .map((unit) => unit.filter((value) => value !== undefined))
    .filter((unit) => unit.length >= 2);
  const values = [...new Set(kept.flat())].sort((a, b) => a - b);
  for (const value of values) {
    if (!Number.isFinite(value)) throw invalid(`a rating is ${value}`);
    if (metric === "ratio" && value < 0) {
      throw invalid("a ratio scale has no negative ratings");
    }
  }
  if (values.length < 2) {
    throw invalid("every rating is the same, so alpha is not defined");
  }
  const places = new Map(values.map((value, index) => [value, index]));
  const totals = new Float64Array(values.length);
  const coincidence = new Matrix(values.length, values.length);
  for (const unit of kept) {
    const counts = new Map<number, number>();
    for (const value of unit) {
      const place = places.get(value) as number;
      counts.set(place, (counts.get(place) ?? 0) + 1);
    }
    for (const [i, inFirst] of counts) {
      totals[i] = (totals[i] as number) + inFirst;
      for (const [j, inSecond] of counts) {
        const pairs = inFirst * (i === j ? inSecond - 1 : inSecond);
        coincidence.set(
          i,
          j,
          coincidence.get(i, j) + pairs / (unit.length - 1),
        );
      }
    }
  }
  const distance = distances(values, totals, metric);
  let observed = 0;
  let expected = 0;
  let n = 0;
  for (let i = 0; i < values.length; i += 1) {
    n += totals[i] as number;
    for (let j = 0; j < values.length; j += 1) {
      const gap = distance(i, j);
      observed += coincidence.get(i, j) * gap;
      expected += (totals[i] as number) * (totals[j] as number) * gap;
    }
  }
  return 1 - ((n - 1) * observed) / expected;
}

function distances(
  values: readonly number[],
  totals: Float64Array,
  metric: AlphaMetric,
): (i: number, j: number) => number {
  // Ratings below value i, plus half of those at it.
  let below = 0;
  const middles = Array.from(totals, (total) => {
    const middle = below + total / 2;
    below += total;
    return middle;
  });
  return (i, j) => {
    if (i === j) return 0;
    const a = values[i] as number;
    const b = values[j] as number;
    switch (metric) {
      case "nominal":
        return 1;
      case "ordinal":
        return ((middles[i] as number) - (middles[j] as number)) ** 2;
      case "interval":
        return (a - b) ** 2;
      case "ratio":
        return ((a - b) / (a + b)) ** 2;
    }
  };
}
