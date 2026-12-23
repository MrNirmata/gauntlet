import { finiteSeries, invalid, probability } from "./check.ts";
import type { Matrix } from "./matrix.ts";
import type { Series } from "./types.ts";

// Each function returns adjusted p-values in the order the raw ones came.
// Reject the ones at or under alpha.

function checked(pValues: Series): Float64Array {
  return Float64Array.from(pValues, (p, index) =>
    probability(p, `pValues[${index}]`),
  );
}

function ascending(values: Float64Array): number[] {
  return Array.from(values.keys()).sort(
    (a, b) => (values[a] as number) - (values[b] as number),
  );
}

// The chance of even one false rejection stays under alpha. holm does the
// same and rejects at least as much. Bonferroni is here for its intervals:
// level 1 - alpha / m for each.
export function bonferroni(pValues: Series): Float64Array {
  const p = checked(pValues);
  return p.map((value) => Math.min(1, value * p.length));
}

// Familywise error, under any dependence.
export function holm(pValues: Series): Float64Array {
  const p = checked(pValues);
  const adjusted = new Float64Array(p.length);
  let floor = 0;
  ascending(p).forEach((index, place) => {
    floor = Math.max(
      floor,
      Math.min(1, (p.length - place) * (p[index] as number)),
    );
    adjusted[index] = floor;
  });
  return adjusted;
}

function stepUp(pValues: Series, penalty: (m: number) => number): Float64Array {
  const p = checked(pValues);
  const adjusted = new Float64Array(p.length);
  const factor = p.length * penalty(p.length);
  const order = ascending(p);
  let ceiling = 1;
  for (let place = order.length; place >= 1; place -= 1) {
    const index = order[place - 1] as number;
    ceiling = Math.min(ceiling, ((p[index] as number) * factor) / place);
    adjusted[index] = ceiling;
  }
  return adjusted;
}

// The expected share of false ones among the rejections. It holds when the
// tests are independent or positively dependent.
export function benjaminiHochberg(pValues: Series): Float64Array {
  return stepUp(pValues, () => 1);
}

// The same promise under any dependence, at the cost of a factor of about
// log(m).
export function benjaminiYekutieli(pValues: Series): Float64Array {
  return stepUp(pValues, (m) => {
    let sum = 0;
    for (let i = 1; i <= m; i += 1) sum += 1 / i;
    return sum;
  });
}

// Romano and Wolf's step-down (2005, 2016). Familywise error, and it uses how
// the statistics move together: a hundred variants of one strategy are not a
// hundred independent tries.
//
// observed has one studentized value per hypothesis, large when the null
// looks false. nullStatistics has one row per bootstrap draw, with the same
// statistics computed on data resampled jointly and centred on the observed
// estimate. For two-sided tests pass absolute values in both.
export function romanoWolf(
  observed: Series,
  nullStatistics: Matrix,
): Float64Array {
  const statistics = finiteSeries(observed, "statistics");
  finiteSeries(nullStatistics.data, "nullStatistics");
  const m = statistics.length;
  if (nullStatistics.columns !== m) {
    throw invalid(
      `${nullStatistics.columns} columns of draws for ${m} statistics`,
    );
  }
  const order = Array.from({ length: m }, (_, index) => index).sort(
    (a, b) => (statistics[b] as number) - (statistics[a] as number),
  );
  const exceeded = new Float64Array(m);
  const draws = nullStatistics.rows;
  for (let draw = 0; draw < draws; draw += 1) {
    // From the least significant up, so the maximum at each place is over
    // that hypothesis and those after it.
    let largest = Number.NEGATIVE_INFINITY;
    for (let place = m - 1; place >= 0; place -= 1) {
      const index = order[place] as number;
      largest = Math.max(largest, nullStatistics.get(draw, index));
      if (largest >= (statistics[index] as number)) {
        exceeded[place] = (exceeded[place] as number) + 1;
      }
    }
  }
  const adjusted = new Float64Array(m);
  let floor = 0;
  order.forEach((index, place) => {
    floor = Math.max(floor, ((exceeded[place] as number) + 1) / (draws + 1));
    adjusted[index] = floor;
  });
  return adjusted;
}
