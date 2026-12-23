import { GauntletError } from "../base/errors.ts";
import type { StrategySource } from "./decide.ts";
import type { StrategyParams } from "./types.ts";

export type Axes = Readonly<Record<string, readonly number[]>>;

const MAX_GRID = 2000;

// Every combination of the values of each axis, in a fixed order.
export function gridFrom(axes: Axes): StrategyParams[] {
  let grid: Record<string, number>[] = [{}];
  for (const name of Object.keys(axes).sort()) {
    const values = axes[name] as readonly number[];
    if (values.length === 0 || new Set(values).size !== values.length) {
      throw new GauntletError(
        "invalid-config",
        `${name} needs values, each one once`,
      );
    }
    if (grid.length * values.length > MAX_GRID) {
      throw new GauntletError(
        "limit-exceeded",
        `a grid of more than ${MAX_GRID} is a search and not a study`,
      );
    }
    grid = grid.flatMap((params) =>
      values.map((value) => ({ ...params, [name]: value })),
    );
  }
  return grid;
}

export function param(params: StrategyParams, name: string): number {
  const value = params[name];
  if (value === undefined || !Number.isFinite(value)) {
    throw new GauntletError(
      "invalid-config",
      `the parameter ${name} is missing`,
    );
  }
  return value;
}

export function count(params: StrategyParams, name: string, least = 1): number {
  const value = param(params, name);
  if (!Number.isInteger(value) || value < least) {
    throw new GauntletError(
      "invalid-config",
      `${name} is ${value}, not a whole number of ${least} or more`,
    );
  }
  return value;
}

// The same strategy with other values on some axes. The grid is made again
// from all axes, so it stays a full product and its size stays the number of
// trials.
export function withAxes(source: StrategySource, axes: Axes): StrategySource {
  const all: Record<string, readonly number[]> = {};
  for (const params of source.grid) {
    for (const [name, value] of Object.entries(params)) {
      const values = all[name] ?? [];
      if (!values.includes(value)) all[name] = [...values, value];
    }
  }
  for (const [name, values] of Object.entries(axes)) {
    if (!Object.hasOwn(all, name)) {
      throw new GauntletError(
        "invalid-config",
        `${source.name} has no parameter ${name}`,
      );
    }
    all[name] = values;
  }
  return { ...source, grid: gridFrom(all) };
}

// The grid points that differ from this one by one step on one axis.
export function neighbours(
  grid: readonly StrategyParams[],
  params: StrategyParams,
): StrategyParams[] {
  const steps = Object.keys(params).map((name) => {
    const values = [...new Set(grid.map((item) => param(item, name)))].sort(
      (a, b) => a - b,
    );
    return { name, values, at: values.indexOf(param(params, name)) };
  });
  return grid.filter((item) => {
    let distance = 0;
    for (const { name, values, at } of steps) {
      distance += Math.abs(values.indexOf(param(item, name)) - at);
    }
    return distance === 1;
  });
}
