import { GauntletError } from "../base/errors.ts";
import type { Series } from "./types.ts";

export function invalid(message: string): GauntletError {
  return new GauntletError("invalid-argument", message);
}

// A copy. A NaN that gets past here turns into a p-value nobody can explain,
// and every comparison with it is false, which reads as "not significant".
export function finiteSeries(
  values: Series,
  name: string,
  atLeast = 1,
): Float64Array {
  if (values.length < atLeast) {
    throw invalid(
      `${name} has ${values.length} values and needs at least ${atLeast}`,
    );
  }
  const copy = new Float64Array(values.length);
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index] as number;
    if (!Number.isFinite(value)) {
      throw invalid(`${name}[${index}] is ${value}, not a finite number`);
    }
    copy[index] = value;
  }
  return copy;
}

export function sameLength(
  a: Series,
  b: Series,
  aName: string,
  bName: string,
): void {
  if (a.length !== b.length) {
    throw invalid(
      `${aName} has ${a.length} values and ${bName} has ${b.length}`,
    );
  }
}

// Strictly inside (0, 1): a level, an error rate, a power.
export function openUnit(value: number, name: string): number {
  if (!(value > 0 && value < 1)) {
    throw invalid(`${name} is ${value} and has to be between 0 and 1`);
  }
  return value;
}

export function probability(value: number, name: string): number {
  if (!(value >= 0 && value <= 1)) {
    throw invalid(`${name} is ${value}, not a probability`);
  }
  return value;
}

export function positive(value: number, name: string): number {
  if (!(value > 0 && value < Number.POSITIVE_INFINITY)) {
    throw invalid(`${name} is ${value} and has to be positive`);
  }
  return value;
}

export function finite(value: number, name: string): number {
  if (!Number.isFinite(value)) {
    throw invalid(`${name} is ${value}, not a finite number`);
  }
  return value;
}

export function wholeNumber(value: number, name: string, atLeast = 0): number {
  if (!Number.isSafeInteger(value) || value < atLeast) {
    throw invalid(
      `${name} is ${value} and has to be a whole number of at least ${atLeast}`,
    );
  }
  return value;
}

// Whether a spread is only what rounding left of values of this size. Every
// task gaining 0.1 gives differences that vary in the 17th digit, and a
// statistic divided by that is a p-value of 0 made of noise.
export function isRounding(spread: number, size: number): boolean {
  return !(spread > 1e-14 * Math.abs(size));
}

export function largestSize(values: Float64Array): number {
  return values.reduce((top, value) => Math.max(top, Math.abs(value)), 0);
}

export function isConstant(values: Series): boolean {
  for (let index = 1; index < values.length; index += 1) {
    if (values[index] !== values[0]) return false;
  }
  return true;
}
