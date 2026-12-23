import { describe, expect, it } from "vitest";
import { MetricRegistry, Prng } from "../../src/base/index.ts";

type Sample = { name: string; labels: Record<string, string>; value: number };

// A reader of the text format, written from its description and not from the
// writer.
function read(text: string): Sample[] {
  expect(text === "" || text.endsWith("\n")).toBe(true);
  const samples: Sample[] = [];
  for (const line of text.split("\n")) {
    if (line === "" || line.startsWith("#")) continue;
    const head = /^([A-Za-z_:][\w:]*)(\{)?/.exec(line);
    if (!head) throw new Error(`bad line ${line}`);
    let rest = line.slice(head[0].length);
    const labels: Record<string, string> = {};
    if (head[2]) {
      while (!rest.startsWith("}")) {
        const pair = /^([A-Za-z_]\w*)="((?:[^"\\]|\\[\\"n])*)",?/.exec(rest);
        if (!pair) throw new Error(`bad labels ${line}`);
        labels[pair[1] as string] = (pair[2] as string).replace(
          /\\(.)/g,
          (_, char: string) => (char === "n" ? "\n" : char),
        );
        rest = rest.slice(pair[0].length);
      }
      rest = rest.slice(1);
    }
    const value = /^ (\S+)$/.exec(rest)?.[1];
    if (value === undefined) throw new Error(`bad value ${line}`);
    samples.push({
      name: head[1] as string,
      labels,
      value: Number(value.replace("Inf", "Infinity")),
    });
  }
  return samples;
}

const INVALID = expect.objectContaining({ code: "invalid-argument" });

describe("MetricRegistry", () => {
  it("writes the text format", () => {
    const registry = new MetricRegistry();
    registry.counter({ name: "runs_total", help: "Runs.\nAll \\ of them." });
    const calls = registry.counter({
      name: "calls_total",
      help: 'Calls to a "tool".',
      labels: ["tool", "ok"],
    });
    calls.add(2, { tool: 'a"b\\c\nd', ok: "no" });
    calls.add(0.5, { ok: "no", tool: 'a"b\\c\nd' });
    const load = registry.gauge({ name: "load", help: "Load." });
    load.set(-Infinity);
    const wait = registry.histogram({
      name: "wait_seconds",
      help: "Wait.",
      buckets: [0.1, 1],
    });
    for (const value of [0.1, 0.5, 7]) wait.observe(value);
    expect(registry.expose()).toBe(
      String.raw`# HELP runs_total Runs.\nAll \\ of them.
# TYPE runs_total counter
runs_total 0
# HELP calls_total Calls to a "tool".
# TYPE calls_total counter
calls_total{tool="a\"b\\c\nd",ok="no"} 2.5
# HELP load Load.
# TYPE load gauge
load -Inf
# HELP wait_seconds Wait.
# TYPE wait_seconds histogram
wait_seconds_bucket{le="0.1"} 1
wait_seconds_bucket{le="1"} 2
wait_seconds_bucket{le="+Inf"} 3
wait_seconds_sum 7.6
wait_seconds_count 3
`,
    );
  });

  it("keeps apart labels that would run together, whatever they hold", () => {
    const registry = new MetricRegistry();
    const seen = registry.counter({
      name: "seen_total",
      help: "",
      labels: ["a", "b"],
    });
    const model = new Map<string, number>();
    const prng = new Prng("labels");
    const parts = ['"', "\\", "\n", ",", "a", "n", "}", " ", "é", '",b="'];
    const word = () =>
      Array.from({ length: prng.int(4) }, () => prng.pick(parts)).join("");
    for (let round = 0; round < 3000; round += 1) {
      const labels = { a: word(), b: word() };
      const key = JSON.stringify([labels.a, labels.b]);
      if (!model.has(key) && model.size === 1000) continue;
      model.set(key, (model.get(key) ?? 0) + 1);
      seen.add(1, labels);
    }
    const samples = read(registry.expose());
    expect(samples).toHaveLength(model.size);
    for (const { labels, value } of samples) {
      const key = JSON.stringify([labels.a, labels.b]);
      expect(value, key).toBe(model.get(key));
    }
  });

  it("counts each observation in every bucket at or above it", () => {
    const registry = new MetricRegistry();
    const buckets = [-1, 0, 0.5, 2, 100];
    const size = registry.histogram({
      name: "size",
      help: "",
      labels: ["kind"],
      buckets,
    });
    const prng = new Prng("buckets");
    const values = Array.from({ length: 2000 }, () =>
      prng.chance(0.2) ? prng.pick(buckets) : prng.normal(0, 40),
    );
    for (const value of values) size.observe(value, { kind: "x" });
    const samples = read(registry.expose());
    for (const bound of [...buckets, Infinity]) {
      const le = bound === Infinity ? "+Inf" : String(bound);
      const sample = samples.find((item) => item.labels.le === le);
      expect(sample?.value, le).toBe(values.filter((v) => v <= bound).length);
    }
    expect(samples.at(-2)?.value).toBeCloseTo(values.reduce((a, b) => a + b));
    expect(samples.at(-1)).toMatchObject({ name: "size_count", value: 2000 });
  });

  it("holds a metric to its limit and counts what went over", () => {
    const registry = new MetricRegistry({ maxSeries: 3 });
    const calls = registry.counter({
      name: "calls_total",
      help: "",
      labels: ["tool"],
    });
    for (let index = 0; index < 10_000; index += 1) {
      calls.add(1, { tool: `t${index}` });
    }
    // One that was there before the limit goes on as itself.
    calls.add(5, { tool: "t1" });
    expect(read(registry.expose())).toEqual([
      { name: "calls_total", labels: { tool: "t0" }, value: 1 },
      { name: "calls_total", labels: { tool: "t1" }, value: 6 },
      { name: "calls_total", labels: { tool: "t2" }, value: 1 },
      { name: "calls_total", labels: { tool: "overflow" }, value: 9997 },
      {
        name: "gauntlet_metrics_overflow_total",
        labels: { metric: "calls_total" },
        value: 9997,
      },
    ]);
  });

  it("does not write one series twice when a label says overflow", () => {
    const registry = new MetricRegistry({ maxSeries: 2 });
    const calls = registry.counter({ name: "c", help: "", labels: ["t"] });
    for (const t of ["overflow", "a", "b"]) calls.add(1, { t });
    const samples = read(registry.expose()).filter((item) => item.name === "c");
    expect(samples.map((item) => [item.labels.t, item.value])).toEqual([
      ["overflow", 2],
      ["a", 1],
    ]);
  });

  it("cuts a long label and mends a broken one", () => {
    const registry = new MetricRegistry();
    const calls = registry.counter({ name: "c", help: "", labels: ["t"] });
    calls.add(1, { t: "x".repeat(1_000_000) });
    calls.add(1, { t: "\ud800" });
    expect(registry.expose().length).toBeLessThan(500);
    expect(registry.expose()).toContain('t="\ufffd"');
  });

  it("refuses wrong names, labels, values, and buckets", () => {
    const registry = new MetricRegistry();
    const make = (name: string, labels: string[] = []) =>
      registry.counter({ name, help: "", labels });
    expect(() => make("a-b")).toThrowError(INVALID);
    expect(() => make("a", ["le"])).toThrowError(INVALID);
    expect(() => make("a", ["__x"])).toThrowError(INVALID);
    expect(() => make("a", ["x", "x"])).toThrowError(INVALID);
    const calls = make("calls", ["tool"]);
    expect(() => calls.add(-1, { tool: "x" })).toThrowError(INVALID);
    expect(() => calls.add(Number.NaN, { tool: "x" })).toThrowError(INVALID);
    expect(() => calls.add(1, {})).toThrowError(/needs the label tool/);
    expect(() => calls.add(1, { tool: "x", more: "y" })).toThrowError(INVALID);
    const buckets = (bounds: number[]) => () =>
      registry.histogram({ name: "h", help: "", buckets: bounds });
    expect(buckets([])).toThrowError(INVALID);
    expect(buckets([1, 1])).toThrowError(INVALID);
    expect(buckets([1, Infinity])).toThrowError(INVALID);
    expect(() => buckets([1])().observe(Number.NaN)).toThrowError(INVALID);
  });

  it("refuses two metrics that would write the same name", () => {
    const registry = new MetricRegistry();
    registry.histogram({ name: "wait", help: "", buckets: [1] });
    const conflict = expect.objectContaining({ code: "conflict" });
    for (const name of [
      "wait",
      "wait_count",
      "wait_bucket",
      "gauntlet_metrics_overflow_total",
    ]) {
      expect(() => registry.gauge({ name, help: "" }), name).toThrowError(
        conflict,
      );
    }
  });
});
