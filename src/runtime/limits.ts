import { GauntletError } from "../base/errors.ts";
import type { ModelClient, Usage } from "../models/types.ts";
import type { Reserved } from "./events.ts";
import type { RunState } from "./state.ts";
import type { RunLimits, StopCause } from "./types.ts";

export const DEFAULT_LIMITS: RunLimits = {
  maxSteps: 50,
  maxToolCalls: 200,
  maxInputTokens: 2_000_000,
  maxOutputTokens: 200_000,
  maxCostUsd: Number.POSITIVE_INFINITY,
  maxWallMs: 60 * 60 * 1000,
};

const NAMES = Object.keys(DEFAULT_LIMITS) as (keyof RunLimits)[];
// An answer that has to stop after fewer tokens is of no use. Money that buys
// less is as good as none.
const MIN_PAID_OUTPUT = 64;
const LONGEST_CYCLE = 4;

export type Stop = { readonly stop: StopCause; readonly detail: string };

export function checkLimits(limits: RunLimits): RunLimits {
  for (const name of NAMES) {
    const value = limits[name];
    // Infinity is no limit. NaN would be none either, without saying so.
    if (typeof value !== "number" || Number.isNaN(value) || value < 0) {
      throw new GauntletError(
        "invalid-config",
        `${name} is a number from 0, or Infinity for no limit`,
      );
    }
  }
  return limits;
}

// JSON has no Infinity.
export function storeLimits(
  limits: RunLimits,
): Readonly<Record<keyof RunLimits, number | null>> {
  const of = (value: number) => (Number.isFinite(value) ? value : null);
  return {
    maxSteps: of(limits.maxSteps),
    maxToolCalls: of(limits.maxToolCalls),
    maxInputTokens: of(limits.maxInputTokens),
    maxOutputTokens: of(limits.maxOutputTokens),
    maxCostUsd: of(limits.maxCostUsd),
    maxWallMs: of(limits.maxWallMs),
  };
}

// What is left of the limits, for a child run: it gets no more than its own
// limits and no more than its parent has.
export function narrowLimits(
  own: RunLimits,
  parent: RunState,
  now: number,
): RunLimits {
  const { limits, usage, lost } = parent;
  const left = (limit: number, used: number): number =>
    Math.max(0, limit - used);
  const cost = spentUsd(parent);
  return {
    maxSteps: Math.min(
      own.maxSteps,
      left(limits.maxSteps, parent.steps + parent.childSteps),
    ),
    maxToolCalls: Math.min(
      own.maxToolCalls,
      left(limits.maxToolCalls, parent.toolCalls),
    ),
    maxInputTokens: Math.min(
      own.maxInputTokens,
      left(limits.maxInputTokens, usage.inputTokens + lost.inputTokens),
    ),
    maxOutputTokens: Math.min(
      own.maxOutputTokens,
      left(limits.maxOutputTokens, usage.outputTokens + lost.outputTokens),
    ),
    maxCostUsd: Math.min(
      own.maxCostUsd,
      limits.maxCostUsd === Number.POSITIVE_INFINITY
        ? limits.maxCostUsd
        : left(limits.maxCostUsd, cost ?? Number.POSITIVE_INFINITY),
    ),
    maxWallMs: Math.min(
      own.maxWallMs,
      left(limits.maxWallMs, elapsedMs(parent, now)),
    ),
  };
}

function spentUsd({ costUsd, lost }: RunState): number | undefined {
  return costUsd === undefined || lost.costUsd === null
    ? undefined
    : costUsd + lost.costUsd;
}

// From the first time a worker took the run. The time a run is down counts,
// and the time it waits for a person does not.
export function elapsedMs(state: RunState, now: number): number {
  if (state.firstLeaseAt === undefined) return 0;
  const waiting =
    state.waitingSince === undefined ? 0 : now - state.waitingSince;
  return Math.max(0, now - state.firstLeaseAt - state.waitedMs - waiting);
}

export type Allowance =
  | {
      readonly ok: true;
      readonly maxOutputTokens: number;
      readonly reserved: Reserved;
    }
  | ({ readonly ok: false } & Stop);

// Decides about a model call before it is made, on the most it can use. The
// input is an estimate, so a run can end past a limit by as much as the
// estimate was too low. It cannot end past it by more than one call.
export function allowModelCall(
  state: RunState,
  model: ModelClient,
  inputTokens: number,
  wantedOutput: number,
): Allowance {
  const { limits, usage, lost } = state;
  const no = (stop: StopCause, detail: string): Allowance => ({
    ok: false,
    stop,
    detail,
  });
  const usedInput = usage.inputTokens + lost.inputTokens;
  if (usedInput + inputTokens > limits.maxInputTokens) {
    return no(
      "token-limit",
      `the next request has about ${inputTokens} input tokens, and ${Math.max(0, limits.maxInputTokens - usedInput)} of ${limits.maxInputTokens} are left`,
    );
  }
  const usedOutput = usage.outputTokens + lost.outputTokens;
  const output = Math.min(wantedOutput, limits.maxOutputTokens - usedOutput);
  if (output < 1) {
    return no(
      "token-limit",
      `all ${limits.maxOutputTokens} output tokens are used`,
    );
  }
  const costOf = (outputTokens: number): number | undefined =>
    model.cost({ inputTokens, outputTokens, cachedInputTokens: 0 });
  if (limits.maxCostUsd === Number.POSITIVE_INFINITY) {
    return {
      ok: true,
      maxOutputTokens: output,
      reserved: {
        inputTokens,
        outputTokens: output,
        costUsd: checkedCost(costOf(output)) ?? null,
      },
    };
  }
  const spent = spentUsd(state);
  const worst = checkedCost(costOf(output));
  if (spent === undefined || worst === undefined) {
    return no(
      "cost-limit",
      `the run has a cost limit, and the price of ${model.id} is not known`,
    );
  }
  const left = limits.maxCostUsd - spent;
  let affordable = output;
  if (worst > left) {
    // The price goes up with the length of the answer, so a shorter one may
    // still fit.
    let low = 0;
    let high = output;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      const cost = checkedCost(costOf(middle));
      if (cost !== undefined && cost <= left) low = middle;
      else high = middle - 1;
    }
    affordable = low;
  }
  if (affordable < Math.min(MIN_PAID_OUTPUT, output)) {
    return no(
      "cost-limit",
      `$${Math.max(0, left)} of $${limits.maxCostUsd} is left, and the next request can cost $${worst}`,
    );
  }
  return {
    ok: true,
    maxOutputTokens: affordable,
    reserved: {
      inputTokens,
      outputTokens: affordable,
      costUsd: checkedCost(costOf(affordable)) ?? null,
    },
  };
}

// NaN and a negative price are prices nobody knows.
export function checkedCost(cost: number | undefined): number | undefined {
  return cost !== undefined && Number.isFinite(cost) && cost >= 0
    ? cost
    : undefined;
}

export function costOf(model: ModelClient, usage: Usage): number | null {
  return checkedCost(model.cost(usage)) ?? null;
}

// Whether the last steps asked the same and got the same. One step `repeats`
// times in a row, or a cycle of two to four steps twice over. The signature
// of a step holds its results, so a loop that gets somewhere is none.
export function findLoop(
  signatures: readonly string[],
  repeats: number,
): string | undefined {
  for (let period = 1; period <= LONGEST_CYCLE; period += 1) {
    const times = period === 1 ? repeats : 2;
    const span = period * times;
    if (signatures.length < span) continue;
    const tail = signatures.slice(-span);
    if (tail.every((item, index) => item === tail[index % period])) {
      return period === 1
        ? `the same calls got the same results ${times} times in a row`
        : `the last ${span} steps are one cycle of ${period}, with the same results each time`;
    }
  }
  return undefined;
}
