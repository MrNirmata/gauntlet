import { describe, expect, it } from "vitest";
import {
  abs,
  add,
  div,
  type Fixed,
  fixed,
  formatFixed,
  fromFloat,
  mul,
  neg,
  ONE,
  Prng,
  quantize,
  type Rounding,
  sign,
  sub,
  sum,
  toNumber,
  ZERO,
} from "../../src/base/index.ts";

const MODES: readonly Rounding[] = ["down", "up", "floor", "ceil", "half-even"];

// A second way to round n/d: every mode is stated through the floor, and the
// floor comes from a remainder that is never negative.
function oracle(n: bigint, d: bigint, mode: Rounding): bigint {
  const top = d < 0n ? -n : n;
  const bottom = d < 0n ? -d : d;
  const mod = ((top % bottom) + bottom) % bottom;
  const floor = (top - mod) / bottom;
  if (mod === 0n) return floor;
  const pick = {
    floor,
    ceil: floor + 1n,
    down: top > 0n ? floor : floor + 1n,
    up: top > 0n ? floor + 1n : floor,
    "half-even":
      mod * 2n < bottom
        ? floor
        : mod * 2n > bottom
          ? floor + 1n
          : floor % 2n === 0n
            ? floor
            : floor + 1n,
  };
  return pick[mode];
}

const UNIT = 100_000_000n;

// Small numbers make ties and exact quotients common. Large ones reach past
// what a double can hold.
function draw(prng: Prng): Fixed {
  const size = prng.pick([10, 1000, 100_000_000, 2 ** 32]);
  let units = BigInt(prng.int(size));
  if (prng.chance(0.3)) units *= BigInt(prng.int(2 ** 32));
  if (prng.chance(0.3)) units *= 5n * 10n ** BigInt(prng.int(9));
  return (prng.chance(0.5) ? -units : units) as Fixed;
}

describe("Fixed", () => {
  it("rounds products, quotients, and steps the way exact rationals do", () => {
    for (let seed = 0; seed < 4000; seed += 1) {
      const prng = new Prng(`fixed-${seed}`);
      const a = draw(prng);
      const b = draw(prng);
      const step = abs(b);
      for (const mode of MODES) {
        const at = `seed fixed-${seed} ${a} ${b} ${mode}`;
        expect(mul(a, b, mode), at).toBe(oracle(a * b, UNIT, mode));
        if (b === 0n) continue;
        expect(div(a, b, mode), at).toBe(oracle(a * UNIT, b, mode));
        expect(quantize(a, step, mode), at).toBe(oracle(a, step, mode) * step);
      }
    }
  });

  it("sends a tie to the even neighbour on both sides of zero", () => {
    const half = fixed("0.5");
    const tiny = (n: bigint) => n as Fixed;
    expect([1n, 3n, 5n, -1n, -3n, -5n].map((n) => mul(tiny(n), half))).toEqual([
      0n,
      2n,
      2n,
      0n,
      -2n,
      -2n,
    ]);
  });

  it("obeys the laws of addition without error", () => {
    const prng = new Prng("laws");
    for (let round = 0; round < 1000; round += 1) {
      const [a, b, c] = [draw(prng), draw(prng), draw(prng)];
      expect(sub(add(a, b), b)).toBe(a);
      expect(sum([a, b, c])).toBe(add(a, add(b, c)));
      expect(add(a, neg(a))).toBe(ZERO);
      expect(mul(a, ONE)).toBe(a);
      expect(sign(neg(a))).toBe(a === 0n ? 0 : -sign(a));
    }
  });

  it("reads back what it writes", () => {
    const prng = new Prng("text");
    for (let round = 0; round < 2000; round += 1) {
      const value = draw(prng);
      expect(fixed(formatFixed(value, prng.int(9)))).toBe(value);
    }
    expect(formatFixed(fixed("-0.5"), 2)).toBe("-0.50");
    expect(formatFixed(fixed("7"), 2)).toBe("7.00");
    expect(formatFixed(fixed("-0"))).toBe("0");
  });

  it.each([
    "",
    " 1",
    "1 ",
    "1\n",
    ".5",
    "5.",
    "1e3",
    "0x10",
    "--1",
    "1,000",
    "Infinity",
    "NaN",
    "\u0661",
    "0.000000001",
  ])("refuses the text %j", (text) => {
    expect(() => fixed(text)).toThrowError(
      expect.objectContaining({ code: "invalid-argument" }),
    );
  });

  it("refuses text too long to be a sum of money", () => {
    expect(() => fixed("9".repeat(1_000_000))).toThrowError(
      expect.objectContaining({ code: "invalid-argument" }),
    );
  });

  it("refuses a number it would have to round, whatever its magnitude", () => {
    expect(fixed(0.1)).toBe(10_000_000n);
    expect(fixed(1e-7)).toBe(10n);
    expect(fixed(1.5e-7)).toBe(15n);
    expect(fixed(-2.5e-7)).toBe(-25n);
    // String(1e-9) has an exponent and String(0.0000123456789) has none.
    for (const value of [1e-9, 1.23456789e-7, 0.0000123456789, 1e21]) {
      expect(() => fixed(value), String(value)).toThrowError(/decimal/);
    }
  });

  it("takes a float that stands for a Fixed back to it in every mode", () => {
    for (let seed = 0; seed < 3000; seed += 1) {
      const prng = new Prng(`float-${seed}`);
      const units = BigInt(prng.int(2 ** 19)) * 2n ** 32n;
      const value = ((units + BigInt(prng.uint32())) *
        (prng.chance(0.5) ? 1n : -1n)) as Fixed;
      for (const mode of MODES) {
        expect(fromFloat(toNumber(value), mode), `float-${seed} ${mode}`).toBe(
          value,
        );
      }
    }
    // The double nearest to 1000.1 is above it.
    expect(fromFloat(1000.1, "up")).toBe(fixed("1000.1"));
    expect(fromFloat(0.1 + 0.2, "up")).toBe(fixed("0.3"));
  });

  it("rounds a float that lies between two units in the asked direction", () => {
    const value = 1.234567891;
    expect(fromFloat(value, "down")).toBe(123_456_789n);
    expect(fromFloat(value, "up")).toBe(123_456_790n);
    expect(fromFloat(-value, "floor")).toBe(-123_456_790n);
    expect(fromFloat(-value, "ceil")).toBe(-123_456_789n);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 1e21]) {
      expect(() => fromFloat(bad)).toThrowError(
        expect.objectContaining({ code: "invalid-argument" }),
      );
    }
  });

  it("converts to the nearest double, also past 2^53 units", () => {
    const prng = new Prng("nearest");
    for (let round = 0; round < 2000; round += 1) {
      const value = draw(prng);
      expect(toNumber(value), String(value)).toBe(Number(formatFixed(value)));
    }
  });

  it("refuses to divide by zero or round to a step that is not positive", () => {
    expect(() => div(ONE, ZERO)).toThrowError(/division by zero/);
    expect(() => quantize(ONE, ZERO, "down")).toThrowError(/positive/);
    expect(() => quantize(ONE, neg(ONE), "down")).toThrowError(/positive/);
  });
});
