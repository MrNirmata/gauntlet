import { GauntletError } from "../base/errors.ts";

// Half open, in bars or in rows.
export type Span = { readonly from: number; readonly to: number };

export type Fold = { readonly train: Span; readonly test: Span };

export type WalkForwardOptions = {
  readonly length: number;
  readonly trainBars: number;
  readonly testBars: number;
  // anchored: the training part starts at 0 and grows. rolling: it keeps its
  // length and moves.
  readonly mode: "anchored" | "rolling";
  // Bars left out between the two parts. As long as the longest label, or a
  // label of the training part is settled inside the test part.
  readonly purgeBars: number;
};

const MAX_FOLDS = 10_000;

// The test parts follow each other without a gap and end at `length`, so
// together they are one out-of-sample record.
export function walkForward(options: WalkForwardOptions): Fold[] {
  const { length, trainBars, testBars, mode, purgeBars } = options;
  whole(trainBars, "trainBars", 1);
  whole(testBars, "testBars", 1);
  whole(purgeBars, "purgeBars", 0);
  const first = trainBars + purgeBars;
  if (first >= length) {
    throw invalid(
      `${length} bars leave nothing to test after ${trainBars} of training and ${purgeBars} of purge`,
    );
  }
  if ((length - first) / testBars > MAX_FOLDS) {
    throw new GauntletError("limit-exceeded", "too many folds");
  }
  const folds: Fold[] = [];
  for (let from = first; from < length; from += testBars) {
    const end = from - purgeBars;
    folds.push({
      train: { from: mode === "anchored" ? 0 : end - trainBars, to: end },
      test: { from, to: Math.min(length, from + testBars) },
    });
  }
  return folds;
}

// When each sample's label starts to be known and when it is settled, both
// included. Samples are in order of their start.
export type LabelSpans = {
  readonly start: ArrayLike<number>;
  readonly end: ArrayLike<number>;
};

export type SampleSplit = {
  readonly train: Uint32Array;
  readonly test: Uint32Array;
};

// Purging takes out every training sample whose label overlaps the time of a
// test label. The embargo also takes out those that start within `embargo`
// after one, because features look back and so carry the test part with them
// (Lopez de Prado, 2018, chapter 7).
export function purgedKFold(
  spans: LabelSpans,
  folds: number,
  embargo: number,
): SampleSplit[] {
  whole(folds, "folds", 2);
  const groups = contiguousGroups(checkSpans(spans), folds);
  return groups.map((_, index) => splitOf(spans, groups, [index], embargo));
}

export type CombinatorialSplits = {
  readonly groups: readonly Span[];
  readonly splits: readonly (SampleSplit & {
    readonly testGroups: readonly number[];
  })[];
  // paths[p][g] is the split that tests group g on path p. Every group of
  // every split is on exactly one path.
  readonly paths: readonly (readonly number[])[];
};

const MAX_COMBINATIONS = 5000;

// Combinatorial purged cross-validation (Lopez de Prado, 2018, chapter 12).
// N groups with k held out make C(N, k) splits and C(N - 1, k - 1) whole
// histories, so the result is a distribution and not one number.
export function combinatorialPurged(
  spans: LabelSpans,
  options: {
    readonly groups: number;
    readonly testGroups: number;
    readonly embargo: number;
  },
): CombinatorialSplits {
  const { groups: count, testGroups, embargo } = options;
  whole(count, "groups", 2);
  whole(testGroups, "testGroups", 1);
  if (testGroups >= count) throw invalid("a split needs a group to train on");
  const chosen = combinations(count, testGroups);
  const groups = contiguousGroups(checkSpans(spans), count);
  const splits = chosen.map((held) => ({
    testGroups: held,
    ...splitOf(spans, groups, held, embargo),
  }));
  // The first path takes, for each group, the first split that tests it, the
  // second path the second, and so on.
  const width = (chosen.length * testGroups) / count;
  const paths = Array.from({ length: width }, () => new Array<number>(count));
  for (let group = 0; group < count; group += 1) {
    let path = 0;
    chosen.forEach((held, split) => {
      if (!held.includes(group)) return;
      (paths[path] as number[])[group] = split;
      path += 1;
    });
  }
  return { groups, splits, paths };
}

function combinations(n: number, k: number): number[][] {
  const result: number[][] = [];
  const build = (from: number, held: readonly number[]): void => {
    if (held.length === k) {
      result.push([...held]);
      if (result.length > MAX_COMBINATIONS) {
        throw new GauntletError(
          "limit-exceeded",
          `${k} of ${n} groups are more than ${MAX_COMBINATIONS} splits`,
        );
      }
      return;
    }
    for (let next = from; next <= n - (k - held.length); next += 1) {
      build(next + 1, [...held, next]);
    }
  };
  build(0, []);
  return result;
}

export function contiguousGroups(length: number, count: number): Span[] {
  whole(count, "groups", 1);
  if (length < count)
    throw invalid(`${length} rows do not make ${count} groups`);
  return Array.from({ length: count }, (_, index) => ({
    from: Math.floor((index * length) / count),
    to: Math.floor(((index + 1) * length) / count),
  }));
}

function checkSpans({ start, end }: LabelSpans): number {
  if (start.length !== end.length) {
    throw invalid(`${start.length} starts and ${end.length} ends`);
  }
  for (let index = 0; index < start.length; index += 1) {
    const from = start[index] as number;
    if (!((end[index] as number) >= from)) {
      throw invalid(`label ${index} ends before it starts`);
    }
    if (index > 0 && from < (start[index - 1] as number)) {
      throw invalid("the samples are not in order of time");
    }
  }
  return start.length;
}

function splitOf(
  { start, end }: LabelSpans,
  groups: readonly Span[],
  held: readonly number[],
  embargo: number,
): SampleSplit {
  if (!(embargo >= 0)) throw invalid(`an embargo of ${embargo}`);
  const test: number[] = [];
  const blocked = held.map((index) => {
    const { from, to } = groups[index] as Span;
    let last = Number.NEGATIVE_INFINITY;
    for (let row = from; row < to; row += 1) {
      test.push(row);
      last = Math.max(last, end[row] as number);
    }
    return { first: start[from] as number, last: last + embargo };
  });
  const testing = new Set(test);
  const train: number[] = [];
  for (let row = 0; row < start.length; row += 1) {
    if (testing.has(row)) continue;
    const from = start[row] as number;
    const to = end[row] as number;
    if (blocked.every(({ first, last }) => to < first || from > last)) {
      train.push(row);
    }
  }
  return { train: Uint32Array.from(train), test: Uint32Array.from(test) };
}

function whole(value: number, name: string, least: number): void {
  if (!Number.isSafeInteger(value) || value < least) {
    throw invalid(
      `${name} is ${value}, not a whole number of ${least} or more`,
    );
  }
}

function invalid(message: string): GauntletError {
  return new GauntletError("invalid-argument", message);
}
