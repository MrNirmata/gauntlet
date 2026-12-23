import { describe, expect, it } from "vitest";
import { type Fixed, fixed, formatFixed } from "../../src/base/fixed.ts";
import { Prng } from "../../src/base/prng.ts";
import {
  isValidPrice,
  isValidSize,
  type PriceMode,
  priceStep,
  roundPrice,
  roundSize,
} from "../../src/market/price.ts";
import type { Side } from "../../src/market/types.ts";

// The rule as the documentation words it, on the written number.
function validByText(sizeDecimals: number, price: Fixed): boolean {
  const [whole = "", fraction = ""] = formatFixed(price).split(".");
  if (fraction === "") return true;
  const figures = `${whole}${fraction}`.replace(/^0+/, "").length;
  return figures <= 5 && fraction.length <= 6 - sizeDecimals;
}

function randomPrice(prng: Prng): Fixed {
  const digits = 1 + prng.int(15);
  let text = String(1 + prng.int(9));
  while (text.length < digits) text += String(prng.int(10));
  // Half of them are short, so that prices on the grid come up often.
  const kept = prng.chance(0.5) ? 1 + prng.int(6) : digits;
  return BigInt(text.slice(0, kept).padEnd(digits, "0")) as Fixed;
}

describe("Hyperliquid prices", () => {
  it.each([
    ["1234.5", 0, true],
    ["1234.56", 0, false],
    ["0.001234", 0, true],
    ["0.0012345", 0, false],
    ["0.01234", 1, true],
    ["0.012345", 1, false],
    ["123456", 0, true],
    ["12345.6", 0, false],
    ["123456", 6, true],
  ])(
    "reads the documented example %s with %i size decimals",
    (text, decimals, valid) => {
      expect(isValidPrice({ sizeDecimals: decimals }, fixed(text))).toBe(valid);
    },
  );

  it("agrees with the rule read off the written number", () => {
    const prng = new Prng(11);
    let valid = 0;
    for (let round = 0; round < 20_000; round += 1) {
      const sizeDecimals = prng.int(7);
      const price = randomPrice(prng);
      const expected = validByText(sizeDecimals, price);
      const label = `round ${round}, ${formatFixed(price)}, ${sizeDecimals}`;
      expect(isValidPrice({ sizeDecimals }, price), label).toBe(expected);
      if (expected) valid += 1;
    }
    expect(valid).toBeGreaterThan(2000);
    expect(valid).toBeLessThan(18_000);
  });

  it("rounds to a neighbour with no valid price in between", () => {
    const prng = new Prng(12);
    for (let round = 0; round < 10_000; round += 1) {
      const instrument = { sizeDecimals: prng.int(7) };
      const price = randomPrice(prng);
      const label = `round ${round}, ${formatFixed(price)}, ${instrument.sizeDecimals}`;
      if (price < priceStep(instrument, price)) continue;
      const down = roundPrice(instrument, price, "buy", "passive");
      const up = roundPrice(instrument, price, "sell", "passive");
      expect(down <= price && price <= up, label).toBe(true);
      expect(validByText(instrument.sizeDecimals, down), label).toBe(true);
      expect(validByText(instrument.sizeDecimals, up), label).toBe(true);
      expect(down === up, label).toBe(isValidPrice(instrument, price));
      for (let probe = 0; probe < 5 && down < up; probe += 1) {
        const inside =
          down + 1n + (BigInt(prng.uint32()) * (up - down - 1n)) / 2n ** 32n;
        if (inside >= up) continue;
        expect(
          validByText(instrument.sizeDecimals, inside as Fixed),
          label,
        ).toBe(false);
      }
      const near = roundPrice(instrument, price, "buy", "nearest");
      expect(near, label).toBe(price - down <= up - price ? down : up);
      expect(roundPrice(instrument, near, "sell", "passive"), label).toBe(near);
    }
  });

  it.each<[string, Side, PriceMode, string]>([
    ["99999.5", "sell", "passive", "100000"],
    ["9.99996", "buy", "aggressive", "10"],
    ["9.99996", "buy", "passive", "9.9999"],
    ["1234.55", "buy", "nearest", "1234.5"],
    ["1234.55", "sell", "nearest", "1234.6"],
    ["123456.4", "sell", "aggressive", "123456"],
  ])("rounds %s for a %s, %s, to %s", (price, side, mode, expected) => {
    const rounded = roundPrice({ sizeDecimals: 2 }, fixed(price), side, mode);
    expect(formatFixed(rounded)).toBe(expected);
  });

  it("refuses a price that rounds to nothing", () => {
    const tiny = fixed("0.0000004");
    expect(() =>
      roundPrice({ sizeDecimals: 0 }, tiny, "buy", "passive"),
    ).toThrow("below the smallest");
    expect(
      formatFixed(roundPrice({ sizeDecimals: 0 }, tiny, "sell", "passive")),
    ).toBe("0.000001");
    expect(() => priceStep({ sizeDecimals: 0 }, fixed(0))).toThrow("positive");
    expect(() => priceStep({ sizeDecimals: 7 }, fixed(1))).toThrow("0 to 6");
  });

  it("never rounds a size up unless told to", () => {
    const instrument = { sizeDecimals: 3 };
    expect(isValidSize(instrument, fixed("1.001"))).toBe(true);
    expect(isValidSize(instrument, fixed("1.0001"))).toBe(false);
    expect(isValidSize(instrument, fixed(0))).toBe(false);
    expect(formatFixed(roundSize(instrument, fixed("1.0019")))).toBe("1.001");
    expect(formatFixed(roundSize(instrument, fixed("0.0009")))).toBe("0");
  });
});
