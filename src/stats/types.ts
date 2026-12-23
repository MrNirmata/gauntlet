export type Interval = {
  readonly low: number;
  readonly high: number;
  readonly level: number;
};

export type Estimate = Interval & {
  readonly value: number;
  readonly n: number;
};

export type TestResult = {
  readonly test: string;
  readonly statistic: number;
  readonly pValue: number;
  readonly n: number;
};

export type Series = readonly number[] | Float64Array;

// Every test that compares two groups takes (baseline, candidate) in that
// order. "greater" is the claim that the candidate is the larger one.
export type Alternative = "two-sided" | "greater" | "less";
