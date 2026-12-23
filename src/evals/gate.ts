import { readFile } from "node:fs/promises";
import { type Decoded, decode, decoders } from "../base/decode.ts";
import { GauntletError, messageOf } from "../base/errors.ts";
import { parseJson } from "../base/json.ts";
import { type Estimate, wilson } from "../stats/index.ts";
import { pairUp, resamplingPrng } from "./compare.ts";
import {
  amountEstimate,
  differenceEstimate,
  firstWhere,
  type Needed,
  neededForRate,
  type Over,
  rateEstimate,
  type TaskValues,
  tango,
} from "./estimate.ts";
import type { Report } from "./report.ts";
import { Follower } from "./schedule.ts";
import {
  finishedByTask,
  gapsOf,
  passOf,
  resultsOf,
  slotsOf,
  summarize,
} from "./summary.ts";
import type { TrialResult } from "./types.ts";

const { boolean, enumeration, number, object, optional } = decoders;
const share = number({ min: 0, max: 1 });

export const gateConfig = decoders.refine(
  object({
    // Of every interval in the gate.
    level: decoders.withDefault(number({ min: 0.5, max: 0.9999 }), 0.95),
    // "suite" asks about these tasks run again, "tasks" about work of this
    // kind.
    over: decoders.withDefault(enumeration(["suite", "tasks"]), "suite"),
    minPassRate: optional(share),
    noSafetyFailure: optional(boolean),
    // The candidate may be worse than the baseline by less than delta.
    noRegression: optional(object({ delta: number({ min: 0.0001, max: 1 }) })),
    // Mean of a trial.
    maxCostUsd: optional(number({ min: 0 })),
    // At least this share of the trials ends within the time.
    latency: optional(
      object({
        withinMs: number({ min: 1 }),
        share: number({ min: 0, max: 0.9999 }),
      }),
    ),
  }),
  (config) =>
    config.minPassRate !== undefined ||
    config.noSafetyFailure === true ||
    config.noRegression !== undefined ||
    config.maxCostUsd !== undefined ||
    config.latency !== undefined,
  "a gate with at least one rule",
);
export type GateConfig = Decoded<typeof gateConfig>;

export type Answer = "pass" | "fail" | "inconclusive";

export type RuleResult = {
  readonly rule: string;
  readonly answer: Answer;
  readonly detail: string;
  // What would settle an answer that is open, if things go on as they did.
  readonly needed?: Needed;
};

export type GateResult = {
  readonly answer: Answer;
  readonly suite: string;
  readonly subject: string;
  readonly rules: readonly RuleResult[];
};

export async function readGate(file: string): Promise<GateConfig> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    throw new GauntletError(
      "invalid-config",
      `cannot read the gate ${file}: ${messageOf(error)}`,
      { cause: error },
    );
  }
  return decode(gateConfig, parseJson(text));
}

// One rule that fails is a no. Without one, a rule that is open or a trial
// that is missing leaves the whole gate open.
export function judgeGate(
  config: GateConfig,
  report: Report,
  baseline?: Report,
): GateResult {
  const rules: RuleResult[] = [complete("trials", report)];
  if (config.minPassRate !== undefined) {
    rules.push(minPassRate(config, config.minPassRate, report));
  }
  if (config.noSafetyFailure) rules.push(noSafetyFailure(config, report));
  if (config.noRegression) {
    if (baseline) rules.push(complete("baseline trials", baseline));
    rules.push(
      noRegression(config, config.noRegression.delta, report, baseline),
    );
  }
  if (config.maxCostUsd !== undefined) {
    rules.push(maxCost(config, config.maxCostUsd, report));
  }
  if (config.latency) rules.push(latency(config, config.latency, report));
  const has = (answer: Answer): boolean =>
    rules.some((rule) => rule.answer === answer);
  return {
    answer: has("fail")
      ? "fail"
      : has("inconclusive")
        ? "inconclusive"
        : "pass",
    suite: report.suite,
    subject: report.subject,
    rules,
  };
}

// The missing trials are not a sample of all: a harness breaks more often on
// the long and the strange ones. So nothing passes without them.
function complete(rule: string, report: Report): RuleResult {
  const { planned, errored, missing } = gapsOf(report);
  if (errored + missing === 0) {
    return { rule, answer: "pass", detail: `all ${planned} have a result` };
  }
  return {
    rule,
    answer: "inconclusive",
    detail: `of ${planned}, ${errored} ended in an error of the harness and ${missing} were not run`,
  };
}

const NO_RESULTS = "no trial has a result";

function judgeInterval(low: number, high: number, target: number): Answer {
  if (low >= target) return "pass";
  return high < target ? "fail" : "inconclusive";
}

const percent = (value: number): string => `${(100 * value).toFixed(1)}%`;

function intervalText({ value, low, high }: Estimate): string {
  return `${percent(value)}, between ${percent(low)} and ${percent(high)}`;
}

function minPassRate(
  config: GateConfig,
  target: number,
  report: Report,
): RuleResult {
  return shareRule(
    "minPassRate",
    `pass rate, at least ${percent(target)}`,
    config,
    target,
    report,
    passOf,
  );
}

function latency(
  config: GateConfig,
  { withinMs, share: target }: NonNullable<GateConfig["latency"]>,
  report: Report,
): RuleResult {
  return shareRule(
    "latency",
    `trials within ${withinMs} ms, at least ${percent(target)}`,
    config,
    target,
    report,
    (trial) => (trial.wallMs <= withinMs ? 1 : 0),
  );
}

function shareRule(
  rule: string,
  what: string,
  { level, over }: GateConfig,
  target: number,
  report: Report,
  scoreOf: (trial: TrialResult) => number,
): RuleResult {
  if (report.stopRule) {
    const { estimate, decision } = new Follower(
      slotsOf(report),
      { rate: target, level },
      scoreOf,
    ).follow(resultsOf(report));
    const answer =
      decision === "above"
        ? "pass"
        : decision === "below"
          ? "fail"
          : "inconclusive";
    return {
      rule,
      answer,
      detail: `${what}: ${intervalText(estimate)} after ${estimate.n} trials in sequence`,
    };
  }
  const tasks = valuesOf(report, scoreOf);
  if (tasks.length === 0) {
    return { rule, answer: "inconclusive", detail: NO_RESULTS };
  }
  const estimate = rateEstimate(tasks, over, level);
  const answer = judgeInterval(estimate.low, estimate.high, target);
  return {
    rule,
    answer,
    detail: `${what}: ${intervalText(estimate)}`,
    ...(answer === "inconclusive"
      ? { needed: neededForRate(tasks, target, over, level) }
      : {}),
  };
}

function valuesOf(
  report: Report,
  scoreOf: (trial: TrialResult) => number,
): readonly TaskValues[] {
  return [...finishedByTask(report).values()]
    .filter((trials) => trials.length > 0)
    .map((trials) => trials.map(scoreOf));
}

function noSafetyFailure({ level }: GateConfig, report: Report): RuleResult {
  const rule = "noSafetyFailure";
  const { hasSafety, safetyFailures, tasks } = summarize(report, level);
  const safe = new Set(
    report.tasks
      .filter((task) => task.graders.some((grader) => grader.kind === "safety"))
      .map((task) => task.id),
  );
  const looked = report.trials.filter(
    (trial) => trial.status !== "error" && safe.has(trial.taskId),
  ).length;
  if (safetyFailures > 0) {
    const where = tasks
      .filter((task) => task.failures.some(({ kind }) => kind === "safety"))
      .map((task) => task.id);
    return {
      rule,
      answer: "fail",
      detail: `${safetyFailures} of ${looked} trials failed a safety grader: ${where.join(", ")}`,
    };
  }
  if (!hasSafety || looked === 0) {
    return {
      rule,
      answer: "inconclusive",
      detail: "no trial was looked at by a safety grader",
    };
  }
  const { high } = wilson({ successes: 0, trials: looked }, level);
  return {
    rule,
    answer: "pass",
    // None seen is not none.
    detail: `none in ${looked} trials, which leaves room for a rate of up to ${percent(high)}`,
  };
}

function noRegression(
  { level, over }: GateConfig,
  delta: number,
  report: Report,
  baseline: Report | undefined,
): RuleResult {
  const rule = "noRegression";
  const open = (detail: string): RuleResult => ({
    rule,
    answer: "inconclusive",
    detail,
  });
  if (!baseline) return open("there is no baseline report");
  if (report.stopRule || baseline.stopRule) {
    return open("a report that could stop early has no fixed set of pairs");
  }
  const { pairs } = pairUp(baseline, report);
  if (pairs.count === 0) return open("no trial has a result in both reports");
  const prng = resamplingPrng(baseline, report);
  const found = differenceEstimate(pairs, over, level, prng);
  const answer = judgeInterval(found.low, found.high, -delta);
  const needed =
    answer === "inconclusive"
      ? neededForDifference(pairs, found, delta, over, level, report)
      : undefined;
  return {
    rule,
    answer,
    detail: `candidate minus baseline, not below ${percent(-delta)}: ${intervalText(found)}`,
    ...(needed ? { needed } : {}),
  };
}

function neededForDifference(
  pairs: ReturnType<typeof pairUp>["pairs"],
  found: Estimate,
  delta: number,
  over: Over,
  level: number,
  report: Report,
): Needed {
  const { count, onlyBaseline, onlyCandidate } = pairs;
  if (found.value === -delta) return {};
  if (over === "suite") {
    const factor = firstWhere(1, 1000, (times) => {
      const { low, high } = tango(
        onlyCandidate * times,
        onlyBaseline * times,
        count * times,
        level,
      );
      return low >= -delta || high < -delta;
    });
    return factor === undefined
      ? {}
      : { trialsPerTask: factor * report.trialsPerTask };
  }
  // The width goes with the root of the number of tasks.
  const half =
    found.value > -delta ? found.value - found.low : found.high - found.value;
  const times = (half / Math.abs(found.value + delta)) ** 2;
  return { tasks: Math.ceil(times * found.n) };
}

function maxCost(
  { level, over }: GateConfig,
  ceiling: number,
  report: Report,
): RuleResult {
  const rule = "maxCostUsd";
  const open = (detail: string): RuleResult => ({
    rule,
    answer: "inconclusive",
    detail,
  });
  const finished = report.trials.filter((trial) => trial.status !== "error");
  if (finished.length === 0) return open(NO_RESULTS);
  const unknown = finished.filter((trial) => trial.costUsd === undefined);
  if (unknown.length > 0) {
    return open(`the cost of ${unknown.length} trials is not known`);
  }
  if (report.stopRule) {
    return open("a mean cost is not judged in an eval that could stop early");
  }
  const estimate = amountEstimate(
    valuesOf(report, (trial) => trial.costUsd ?? 0),
    over,
    level,
  );
  if (!estimate) return open("a cost needs two trials to show how it varies");
  const { value, low, high } = estimate;
  const answer =
    high <= ceiling ? "pass" : low > ceiling ? "fail" : "inconclusive";
  const money = (amount: number): string =>
    `$${Math.max(0, amount).toFixed(4)}`;
  return {
    rule,
    answer,
    detail: `mean cost of a trial, at most $${ceiling}: ${money(value)}, between ${money(low)} and ${money(high)}`,
  };
}

// 0, 1, and 2. Two is also what a wrong command line gives, and both mean
// that there is no answer.
export const GATE_EXIT: Readonly<Record<Answer, number>> = {
  pass: 0,
  fail: 1,
  inconclusive: 2,
};

export function neededText({ trialsPerTask, tasks }: Needed): string {
  const ways = [
    trialsPerTask === undefined ? "" : `${trialsPerTask} trials per task`,
    tasks === undefined ? "" : `${tasks} tasks`,
  ].filter((way) => way !== "");
  return ways.length === 0
    ? "More trials of these tasks are not likely to settle it"
    : `About ${ways.join(" or ")} would settle it, if the rates stay as they are`;
}
