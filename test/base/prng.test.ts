import { describe, expect, it } from "vitest";
import { idSource, Prng, VirtualClock } from "../../src/base/index.ts";

// Outputs of Blackman and Vigna's C code for xoshiro128**, seeded by the C
// code of splitmix32, compiled and run on their own.
const VECTORS: readonly (readonly [number, readonly number[], number])[] = [
  [
    0,
    [1789933344, 44971166, 2521387044, 3848737593, 1138324114, 749234105],
    2741341684,
  ],
  [
    42,
    [660444221, 3652823732, 77672526, 910233633, 2297337756, 3786072677],
    3419687383,
  ],
  [
    0xffffffff,
    [4104197751, 1825856343, 1152209388, 2427537429, 3685145430, 609215610],
    330969164,
  ],
];

// The 99.99th percentile of chi-squared, by the Wilson-Hilferty formula.
function chiLimit(freedom: number): number {
  const spread = 2 / (9 * freedom);
  return freedom * (1 - spread + 3.719 * Math.sqrt(spread)) ** 3;
}

describe("Prng", () => {
  it.each(VECTORS)(
    "gives the reference stream for seed %i",
    (seed, first, later) => {
      const prng = new Prng(seed);
      expect(first.map(() => prng.uint32())).toEqual(first);
      for (let skip = 0; skip < 9994; skip += 1) prng.uint32();
      expect(prng.uint32()).toBe(later);
    },
  );

  it.each([2, 6, 10, 100, 3 * 2 ** 30])(
    "spreads int(%i) evenly over its range",
    (bound) => {
      const cells = Math.min(bound, 100);
      const counts = new Array<number>(cells).fill(0);
      const prng = new Prng(`uniform-${bound}`);
      const draws = 100_000;
      for (let index = 0; index < draws; index += 1) {
        const cell = Math.floor((prng.int(bound) * cells) / bound);
        counts[cell] = (counts[cell] ?? 0) + 1;
      }
      const expected = draws / cells;
      const chi = counts.reduce(
        (t, n) => t + (n - expected) ** 2 / expected,
        0,
      );
      expect(chi).toBeLessThan(chiLimit(cells - 1));
    },
  );

  it("has the moments of the distributions it names", () => {
    const count = 200_000;
    const moments = (draw: () => number): [number, number, number] => {
      const values = Array.from({ length: count }, draw);
      const mean = values.reduce((t, v) => t + v, 0) / count;
      const central = (power: number) =>
        values.reduce((t, v) => t + (v - mean) ** power, 0) / count;
      return [mean, central(2), central(4)];
    };
    const prng = new Prng("moments");
    // Each tolerance is about five standard errors.
    const [mean, variance, fourth] = moments(() => prng.normal(3, 2));
    expect(Math.abs(mean - 3)).toBeLessThan(0.023);
    expect(Math.abs(variance - 4)).toBeLessThan(0.064);
    expect(Math.abs(fourth / variance ** 2 - 3)).toBeLessThan(0.06);
    const [waitMean, waitVariance] = moments(() => prng.exponential(4));
    expect(Math.abs(waitMean - 0.25)).toBeLessThan(0.003);
    expect(Math.abs(waitVariance - 0.0625)).toBeLessThan(0.002);
    const [half, twelfth] = moments(() => prng.next());
    expect(Math.abs(half - 0.5)).toBeLessThan(0.0033);
    expect(Math.abs(twelfth - 1 / 12)).toBeLessThan(0.0009);
  });

  it("gives every order of four items the same share", () => {
    const prng = new Prng("orders");
    const seen = new Map<string, number>();
    for (let round = 0; round < 48_000; round += 1) {
      const key = prng.shuffle([0, 1, 2, 3]).join("");
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
    expect(seen.size).toBe(24);
    let chi = 0;
    for (const count of seen.values()) chi += (count - 2000) ** 2 / 2000;
    expect(chi).toBeLessThan(chiLimit(23));
  });

  it("forks a stream that does not depend on earlier draws", () => {
    const early = new Prng(7);
    const late = new Prng(7);
    for (let index = 0; index < 100; index += 1) late.normal();
    expect(late.fork("fees").uint32()).toBe(early.fork("fees").uint32());
    expect(early.fork("fees").uint32()).not.toBe(early.fork("fee").uint32());
  });

  it("refuses a seed or a bound that makes no sense", () => {
    const invalid = expect.objectContaining({ code: "invalid-argument" });
    for (const seed of [Number.NaN, 0.5, Number.POSITIVE_INFINITY]) {
      expect(() => new Prng(seed)).toThrowError(invalid);
    }
    for (const bound of [0, -1, 1.5, 2 ** 32 + 1, Number.NaN]) {
      expect(() => new Prng(1).int(bound)).toThrowError(invalid);
    }
    expect(() => new Prng(1).pick([])).toThrowError(invalid);
  });
});

describe("idSource", () => {
  it("makes ids that sort by the millisecond they were made in", async () => {
    const clock = new VirtualClock(1_700_000_000_000);
    const next = idSource(clock, new Prng(1));
    const ids: string[] = [];
    for (let index = 0; index < 200; index += 1) {
      ids.push(next("run"));
      await clock.advance(1);
    }
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(200);
    for (const id of ids) expect(id).toMatch(/^run_[0-9a-hjkmnp-tv-z]{22}$/);
  });
});
