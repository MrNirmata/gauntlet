import { readFileSync } from "node:fs";
import { expect } from "vitest";
import type { Prng } from "../../src/base/index.ts";

export function load<T>(name: string): T {
  const file = new URL(`./fixtures/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

// Relative error, so a tail of 1e-80 is held to as many digits as 0.5.
export function near(
  actual: number,
  expected: number,
  tolerance: number,
  what = "",
): void {
  const error =
    expected === 0 ? Math.abs(actual) : Math.abs(actual / expected - 1);
  if (actual !== expected && !(error <= tolerance)) {
    expect.fail(`${what} is ${actual}, not ${expected}: off by ${error}`);
  }
}

export function allNear(
  actual: ArrayLike<number>,
  expected: ArrayLike<number>,
  tolerance: number,
  what = "",
): void {
  expect(actual.length, what).toBe(expected.length);
  for (let index = 0; index < expected.length; index += 1) {
    near(
      actual[index] as number,
      expected[index] as number,
      tolerance,
      `${what}[${index}]`,
    );
  }
}

export function draws(
  n: number,
  draw: (index: number) => number,
): Float64Array {
  return Float64Array.from({ length: n }, (_, index) => draw(index));
}

export function autoregression(
  n: number,
  phi: number,
  prng: Prng,
): Float64Array {
  let last = prng.normal() / Math.sqrt(1 - phi * phi);
  return draws(n, () => {
    const value = last;
    last = phi * last + prng.normal();
    return value;
  });
}

// The share of `runs` in which the event happens, with four standard errors
// of a share that is really `rate`.
export function frequency(runs: number, event: (run: number) => boolean) {
  let hits = 0;
  for (let run = 0; run < runs; run += 1) if (event(run)) hits += 1;
  return {
    share: hits / runs,
    slack: (rate: number) => 4 * Math.sqrt((rate * (1 - rate)) / runs),
  };
}
