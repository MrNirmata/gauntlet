import { GauntletError } from "./errors.ts";

export const METRICS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

type Labels<L extends string> = Readonly<Record<L, string>>;
// The labels may be left out when there are none.
type LabelArgs<L extends string> = [L] extends [never] ? [] : [Labels<L>];

export type Counter<L extends string = never> = {
  add(amount: number, ...labels: LabelArgs<L>): void;
};
export type Gauge<L extends string = never> = {
  set(value: number, ...labels: LabelArgs<L>): void;
  add(amount: number, ...labels: LabelArgs<L>): void;
};
export type Histogram<L extends string = never> = {
  observe(value: number, ...labels: LabelArgs<L>): void;
};

export type MetricOptions<L extends string> = {
  readonly name: string;
  readonly help: string;
  readonly labels?: readonly L[];
};
export type HistogramOptions<L extends string> = MetricOptions<L> & {
  // Upper bounds, ascending. The bucket for +Inf is added.
  readonly buckets: readonly number[];
};

export type RegistryOptions = {
  // How many series one metric may have, besides the one for the overflow.
  readonly maxSeries?: number;
};

const DEFAULT_MAX_SERIES = 1000;
const MAX_LABEL_VALUE = 256;
const OVERFLOW = "overflow";
const OVERFLOW_METRIC = "gauntlet_metrics_overflow_total";

type Kind = "counter" | "gauge" | "histogram";

type Series = {
  readonly labels: readonly string[];
  // The value, or the sum of what a histogram observed.
  value: number;
  // One count per bucket, each observation in one of them, +Inf last.
  readonly buckets: number[];
};

// A label whose value comes from outside, such as the name of a tool, can take
// any number of values, and each is a series that is kept for ever. Past the
// limit new combinations share one series, with "overflow" in every label,
// and gauntlet_metrics_overflow_total says how many updates went there.
export class MetricRegistry {
  readonly #metrics = new Map<string, Metric>();
  readonly #maxSeries: number;

  constructor(options: RegistryOptions = {}) {
    this.#maxSeries = options.maxSeries ?? DEFAULT_MAX_SERIES;
    if (!Number.isInteger(this.#maxSeries) || this.#maxSeries < 1) {
      throw invalid("maxSeries is at least 1");
    }
  }

  counter<const L extends string = never>(
    options: MetricOptions<L>,
  ): Counter<L> {
    const metric = this.#register("counter", options, []);
    return {
      add(amount, ...labels) {
        // Also refuses NaN, which would stay in the sum for good.
        if (!(amount >= 0 && amount < Infinity)) {
          throw invalid(`${options.name} cannot go up by ${amount}`);
        }
        metric.series(labels[0]).value += amount;
      },
    };
  }

  gauge<const L extends string = never>(options: MetricOptions<L>): Gauge<L> {
    const metric = this.#register("gauge", options, []);
    return {
      set(value, ...labels) {
        metric.series(labels[0]).value = value;
      },
      add(amount, ...labels) {
        metric.series(labels[0]).value += amount;
      },
    };
  }

  histogram<const L extends string = never>(
    options: HistogramOptions<L>,
  ): Histogram<L> {
    const bounds = [...options.buckets];
    const ascending = bounds.every(
      (bound, index) =>
        Number.isFinite(bound) &&
        (index === 0 || bound > (bounds[index - 1] as number)),
    );
    if (bounds.length === 0 || !ascending) {
      throw invalid(`the buckets of ${options.name} do not ascend`);
    }
    const metric = this.#register("histogram", options, bounds);
    return {
      observe(value, ...labels) {
        if (!Number.isFinite(value)) {
          throw invalid(`${options.name} cannot observe ${value}`);
        }
        const series = metric.series(labels[0]);
        const found = bounds.findIndex((bound) => value <= bound);
        const slot = found === -1 ? bounds.length : found;
        series.buckets[slot] = (series.buckets[slot] as number) + 1;
        series.value += value;
      },
    };
  }

  // The Prometheus text format, version 0.0.4.
  expose(): string {
    const lines: string[] = [];
    const overflowed: string[] = [];
    for (const metric of this.#metrics.values()) {
      metric.write(lines);
      if (metric.overflowed > 0) {
        const name = labelText(["metric"], [metric.name]);
        overflowed.push(`${OVERFLOW_METRIC}${name} ${metric.overflowed}`);
      }
    }
    if (overflowed.length > 0) {
      lines.push(
        `# HELP ${OVERFLOW_METRIC} Updates to a series past the limit of its metric.`,
        `# TYPE ${OVERFLOW_METRIC} counter`,
        ...overflowed,
      );
    }
    return lines.map((line) => `${line}\n`).join("");
  }

  #register(
    kind: Kind,
    options: MetricOptions<string>,
    bounds: readonly number[],
  ): Metric {
    const metric = new Metric(kind, options, bounds, this.#maxSeries);
    const taken = new Set([OVERFLOW_METRIC]);
    for (const other of this.#metrics.values()) {
      for (const name of other.sampleNames()) taken.add(name);
    }
    if (metric.sampleNames().some((name) => taken.has(name))) {
      throw new GauntletError(
        "conflict",
        `there is already a metric that writes ${metric.name}`,
      );
    }
    this.#metrics.set(metric.name, metric);
    return metric;
  }
}

class Metric {
  readonly name: string;
  overflowed = 0;
  readonly #kind: Kind;
  readonly #help: string;
  readonly #labels: readonly string[];
  readonly #bounds: readonly number[];
  readonly #maxSeries: number;
  readonly #series = new Map<string, Series>();
  #overflow: Series | undefined;

  constructor(
    kind: Kind,
    options: MetricOptions<string>,
    bounds: readonly number[],
    maxSeries: number,
  ) {
    this.name = options.name;
    this.#kind = kind;
    this.#help = options.help;
    this.#labels = [...(options.labels ?? [])];
    this.#bounds = bounds;
    this.#maxSeries = maxSeries;
    if (!/^[A-Za-z_:][\w:]*$/.test(this.name)) {
      throw invalid(`${JSON.stringify(this.name)} is not a metric name`);
    }
    for (const label of this.#labels) {
      const reserved = label.startsWith("__") || label === "le";
      if (reserved || !/^[A-Za-z_]\w*$/.test(label)) {
        throw invalid(`${JSON.stringify(label)} is not a label name`);
      }
    }
    if (new Set(this.#labels).size !== this.#labels.length) {
      throw invalid(`${this.name} has the same label twice`);
    }
    // A metric without labels has one series, and it is 0 before anything
    // happens. An absent one cannot be told from a process that is down.
    if (this.#labels.length === 0) this.series(undefined);
  }

  sampleNames(): string[] {
    const { name } = this;
    if (this.#kind !== "histogram") return [name];
    return [name, `${name}_bucket`, `${name}_sum`, `${name}_count`];
  }

  series(given: Labels<string> | undefined): Series {
    const values = this.#labels.map((label) => {
      const value =
        given && Object.hasOwn(given, label) ? given[label] : undefined;
      if (typeof value !== "string") {
        throw invalid(`${this.name} needs the label ${label}`);
      }
      return value.slice(0, MAX_LABEL_VALUE).toWellFormed();
    });
    if (Object.keys(given ?? {}).length > values.length) {
      throw invalid(`${this.name} has the labels ${this.#labels.join(", ")}`);
    }
    const key = JSON.stringify(values);
    const known = this.#series.get(key);
    if (known) return known;
    if (this.#series.size < this.#maxSeries) {
      const series = this.#empty(values);
      this.#series.set(key, series);
      return series;
    }
    this.overflowed += 1;
    // Someone may have used that very word before the limit, and the same
    // series must not be written twice.
    const shared = this.#labels.map(() => OVERFLOW);
    this.#overflow ??=
      this.#series.get(JSON.stringify(shared)) ?? this.#empty(shared);
    return this.#overflow;
  }

  #empty(labels: readonly string[]): Series {
    const slots = this.#kind === "histogram" ? this.#bounds.length + 1 : 0;
    return { labels, value: 0, buckets: new Array<number>(slots).fill(0) };
  }

  write(lines: string[]): void {
    const { name } = this;
    const help = this.#help.replaceAll("\\", "\\\\").replaceAll("\n", "\\n");
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${this.#kind}`);
    const all = new Set(this.#series.values());
    if (this.#overflow) all.add(this.#overflow);
    for (const series of all) {
      const labels = labelText(this.#labels, series.labels);
      if (this.#kind !== "histogram") {
        lines.push(`${name}${labels} ${numberText(series.value)}`);
        continue;
      }
      let total = 0;
      for (const [index, count] of series.buckets.entries()) {
        // Each bucket counts everything up to its bound.
        total += count;
        const bound = numberText(this.#bounds[index] ?? Infinity);
        const within = labelText(
          [...this.#labels, "le"],
          [...series.labels, bound],
        );
        lines.push(`${name}_bucket${within} ${total}`);
      }
      lines.push(`${name}_sum${labels} ${numberText(series.value)}`);
      lines.push(`${name}_count${labels} ${total}`);
    }
  }
}

function invalid(message: string): GauntletError {
  return new GauntletError("invalid-argument", message);
}

function numberText(value: number): string {
  if (value === Infinity) return "+Inf";
  if (value === -Infinity) return "-Inf";
  return String(value);
}

function labelText(
  names: readonly string[],
  values: readonly string[],
): string {
  if (names.length === 0) return "";
  const pairs = names.map((name, index) => {
    const value = (values[index] as string)
      .replaceAll("\\", "\\\\")
      .replaceAll('"', '\\"')
      .replaceAll("\n", "\\n");
    return `${name}="${value}"`;
  });
  return `{${pairs.join(",")}}`;
}
