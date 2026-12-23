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
