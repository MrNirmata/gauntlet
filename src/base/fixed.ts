import { GauntletError } from "./errors.ts";

// Money and size are integers in units of 1e-8, held in a bigint. 0.1 + 0.2
// is 0.3 here. Every balance, fee, and position in the venue and the risk
// engine is a Fixed. Statistics and models use plain floats, where a rounding
// error is noise and not somebody's money.
declare const fixedBrand: unique symbol;
export type Fixed = bigint & { readonly [fixedBrand]: true };

export const FIXED_DECIMALS = 8;
const ONE_UNITS = 100_000_000n;

export type Rounding = "down" | "up" | "floor" | "ceil" | "half-even";

export const ZERO = 0n as Fixed;
export const ONE = ONE_UNITS as Fixed;

const PATTERN = /^([+-]?)(\d+)(?:\.(\d+))?$/;
// Longer than the longest double written out in full.
const MAX_TEXT = 400;

export function fixed(value: string | number): Fixed {
  const text = typeof value === "number" ? numberText(value) : value;
  if (text.length > MAX_TEXT) {
    throw new GauntletError(
      "invalid-argument",
      `a decimal has at most ${MAX_TEXT} characters`,
    );
  }
  const match = PATTERN.exec(text);
  if (!match) {
    throw new GauntletError("invalid-argument", `${text} is not a decimal`);
  }
  const fraction = (match[3] ?? "").replace(/0+$/, "");
  if (fraction.length > FIXED_DECIMALS) {
    throw new GauntletError(
      "invalid-argument",
      `${text} has more than ${FIXED_DECIMALS} decimals`,
    );
  }
  const units =
    BigInt(match[2] as string) * ONE_UNITS +
    BigInt(fraction.padEnd(FIXED_DECIMALS, "0"));
  return (match[1] === "-" ? -units : units) as Fixed;
}

// A float carries noise past the eighth decimal, so it is rounded, where a
// string with too many decimals is refused. Below 2^26 the double nearest to a
// Fixed is that Fixed in every mode: 1000.1 is held as 1000.10000000000002,
// and "up" must not make a unit out of that. From there on a double cannot
// tell two neighbours apart.
export function fromFloat(
  value: number,
  rounding: Rounding = "half-even",
): Fixed {
  if (!Number.isFinite(value)) {
    throw new GauntletError("invalid-argument", `${value} is not a decimal`);
  }
  // From 1e21 up, toFixed writes an exponent.
  if (Math.abs(value) >= 1e21) {
    throw new GauntletError("invalid-argument", `${value} is out of range`);
  }
  const text = Math.abs(value).toFixed(FIXED_DECIMALS + 6);
  const [whole, fraction] = text.split(".") as [string, string];
  const wide = BigInt(whole + fraction);
  const signed = value < 0 ? -wide : wide;
  const nearest = divide(signed, 1_000_000n, "half-even") as Fixed;
  if (toNumber(nearest) === value) return nearest;
  return divide(signed, 1_000_000n, rounding) as Fixed;
}

function numberText(value: number): string {
  if (!Number.isFinite(value)) {
    throw new GauntletError("invalid-argument", `${value} is not a decimal`);
  }
  // Below 1e-6 String writes an exponent. The digits are moved and not
  // rounded, so that 1e-9 is refused like "0.000000001" and is not zero.
  const match = /^(-?)(\d)(?:\.(\d+))?e-(\d+)$/.exec(String(value));
  if (!match) return String(value);
  const [, minus, whole, fraction = "", places] = match;
  return `${minus}0.${"0".repeat(Number(places) - 1)}${whole}${fraction}`;
}

const EXACT_UNITS = BigInt(Number.MAX_SAFE_INTEGER);

export function toNumber(value: Fixed): number {
  // Past 2^53 units the bigint is rounded on the way to a double, and the
  // division rounds a second time. Reading the text rounds once.
  if (value > EXACT_UNITS || value < -EXACT_UNITS) {
    return Number(formatFixed(value));
  }
  return Number(value) / Number(ONE_UNITS);
}

export function formatFixed(value: Fixed, minDecimals = 0): string {
  const negative = value < 0n;
  const units = negative ? -value : value;
  const whole = units / ONE_UNITS;
  const fraction = (units % ONE_UNITS)
    .toString()
    .padStart(FIXED_DECIMALS, "0")
    .replace(/0+$/, "")
    .padEnd(minDecimals, "0");
  const text = fraction.length > 0 ? `${whole}.${fraction}` : `${whole}`;
  return negative ? `-${text}` : text;
}

export function add(a: Fixed, b: Fixed): Fixed {
  return (a + b) as Fixed;
}

export function sub(a: Fixed, b: Fixed): Fixed {
  return (a - b) as Fixed;
}

export function neg(a: Fixed): Fixed {
  return -a as Fixed;
}

export function abs(a: Fixed): Fixed {
  return (a < 0n ? -a : a) as Fixed;
}

export function mul(
  a: Fixed,
  b: Fixed,
  rounding: Rounding = "half-even",
): Fixed {
  return divide(a * b, ONE_UNITS, rounding) as Fixed;
}

export function div(
  a: Fixed,
  b: Fixed,
  rounding: Rounding = "half-even",
): Fixed {
  if (b === 0n) throw new GauntletError("invalid-argument", "division by zero");
  return divide(a * ONE_UNITS, b, rounding) as Fixed;
}

export function min(a: Fixed, b: Fixed): Fixed {
  return a < b ? a : b;
}

export function max(a: Fixed, b: Fixed): Fixed {
  return a > b ? a : b;
}

export function sign(a: Fixed): -1 | 0 | 1 {
  return a > 0n ? 1 : a < 0n ? -1 : 0;
}

export function sum(values: Iterable<Fixed>): Fixed {
  let total = 0n;
  for (const value of values) total += value;
  return total as Fixed;
}

// The multiple of step on the given side of value.
export function quantize(value: Fixed, step: Fixed, rounding: Rounding): Fixed {
  if (step <= 0n) {
    throw new GauntletError("invalid-argument", "step must be positive");
  }
  return (divide(value, step, rounding) * step) as Fixed;
}

function divide(
  numerator: bigint,
  denominator: bigint,
  rounding: Rounding,
): bigint {
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  if (remainder === 0n) return quotient;
  const away = numerator < 0n === denominator < 0n ? 1n : -1n;
  switch (rounding) {
    case "down":
      return quotient;
    case "up":
      return quotient + away;
    case "floor":
      return away === 1n ? quotient : quotient - 1n;
    case "ceil":
      return away === 1n ? quotient + 1n : quotient;
    case "half-even": {
      const twice = (remainder < 0n ? -remainder : remainder) * 2n;
      const size = denominator < 0n ? -denominator : denominator;
      if (twice < size) return quotient;
      if (twice > size) return quotient + away;
      return quotient % 2n === 0n ? quotient : quotient + away;
    }
  }
}
