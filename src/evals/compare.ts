import { GauntletError } from "../base/errors.ts";
import { Prng } from "../base/prng.ts";
import {
  benjaminiHochberg,
  fisherExact,
  holm,
  mcnemarExact,
} from "../stats/index.ts";
import {
  type Difference,
  detectable,
  differenceEstimate,
  type Pairs,
} from "./estimate.ts";
import type { Report } from "./report.ts";
import { finishedByTask, passOf } from "./summary.ts";

export type Correction = "holm" | "bh";

export type CompareOptions = {
  // Of the intervals. The tests use 1 - level.
  readonly level?: number;
  readonly correction?: Correction;
};

export type TaskComparison = {
  readonly id: string;
  readonly title: string;
  readonly baseline: { readonly passes: number; readonly trials: number };
  readonly candidate: { readonly passes: number; readonly trials: number };
  // Fisher, one-sided: the candidate is worse on this task.
  readonly pValue: number;
  // After the correction for the number of tasks.
  readonly adjusted: number;
  readonly regressed: boolean;
};

export type Comparison = {
  readonly baseline: string;
  readonly candidate: string;
  readonly suite: string;
  readonly level: number;
  readonly pairs: number;
  // Trials of one report without a counterpart in the other. They are left
  // out.
  readonly unpaired: number;
  readonly onlyBaseline: number;
  readonly onlyCandidate: number;
  readonly mcnemarP: number;
  readonly overTasks: Difference;
  readonly overSuite: Difference;
  readonly verdict: "better" | "worse" | "no-difference-found";
  // What a comparison of this size would find four times out of five. Without
  // it "no difference found" reads like "there is none".
  readonly detectable?: number;
  readonly correction: Correction;
  readonly tasks: readonly TaskComparison[];
  // False when a task that went from always to never would still not stand
  // out after the correction.
  readonly canFindRegressions: boolean;
};

export function pairUp(
  baseline: Report,
  candidate: Report,
): { readonly pairs: Pairs; readonly unpaired: number } {
  checkComparable(baseline, candidate);
  const other = finishedByTask(baseline);
  const tasks: { baseline: number[]; candidate: number[] }[] = [];
  let onlyBaseline = 0;
  let onlyCandidate = 0;
  let count = 0;
  let total = 0;
  for (const [id, trials] of finishedByTask(candidate)) {
    const before = new Map(
      (other.get(id) ?? []).map((trial) => [trial.trial, trial]),
    );
    total += trials.length + before.size;
    const task = { baseline: [] as number[], candidate: [] as number[] };
    for (const trial of trials) {
      const twin = before.get(trial.trial);
      if (!twin) continue;
      if (twin.seed !== trial.seed) {
        throw new GauntletError(
          "corrupt",
          `${id} trial ${trial.trial} has another seed in each report`,
        );
      }
      const [was, is] = [passOf(twin), passOf(trial)];
      task.baseline.push(was);
      task.candidate.push(is);
      if (was > is) onlyBaseline += 1;
      if (is > was) onlyCandidate += 1;
      count += 1;
    }
    if (task.baseline.length > 0) tasks.push(task);
  }
  return {
    pairs: { tasks, onlyBaseline, onlyCandidate, count },
    unpaired: total - 2 * count,
  };
}

function checkComparable(baseline: Report, candidate: Report): void {
  const refuse = (why: string): never => {
    throw new GauntletError("invalid-argument", `cannot compare: ${why}`);
  };
  if (baseline.suiteDigest !== candidate.suiteDigest) {
    refuse(
      baseline.suite === candidate.suite
        ? `the suite ${baseline.suite} changed between the two reports`
        : `one report is of ${baseline.suite}, the other of ${candidate.suite}`,
    );
  }
  if (baseline.seed !== candidate.seed) {
    refuse(
      `the seeds are ${baseline.seed} and ${candidate.seed}, so the two met other worlds`,
    );
  }
  if (baseline.stopRule || candidate.stopRule) {
    refuse(
      "a report that could stop early has a number of trials that depends on its results",
    );
  }
}

// Fixed, so that the same two reports always give the same answer.
export function resamplingPrng(baseline: Report, candidate: Report): Prng {
  return new Prng(`compare/${baseline.suiteDigest}/${candidate.seed}`);
}

export function compareReports(
  baseline: Report,
  candidate: Report,
  options: CompareOptions = {},
): Comparison {
  const { level = 0.95, correction = "holm" } = options;
  if (!(level >= 0.5 && level < 1)) {
    throw new GauntletError("invalid-argument", "a level is from 0.5 to 1");
  }
  const { pairs, unpaired } = pairUp(baseline, candidate);
  if (pairs.count === 0) {
    throw new GauntletError(
      "invalid-argument",
      "cannot compare: no trial has a result in both reports",
    );
  }
  const alpha = 1 - level;
  const prng = resamplingPrng(baseline, candidate);
  const overTasks = differenceEstimate(pairs, "tasks", level, prng);
  const overSuite = differenceEstimate(pairs, "suite", level, prng);
  const { onlyBaseline, onlyCandidate } = pairs;
  const mcnemarP = mcnemarExact(onlyBaseline, onlyCandidate).pValue;
  // McNemar takes the pairs for independent, and pairs of one task are not.
  // The interval over tasks knows that, and with few tasks it is the weaker
  // of the two. A verdict needs both.
  const sure = mcnemarP <= alpha;
  const verdict =
    sure && overTasks.low > 0
      ? "better"
      : sure && overTasks.high < 0
        ? "worse"
        : "no-difference-found";
  const least = detectable(pairs, overTasks, alpha);
  const { tasks, canFindRegressions } = compareTasks(
    baseline,
    candidate,
    correction,
    alpha,
  );
  return {
    baseline: baseline.subject,
    candidate: candidate.subject,
    suite: candidate.suite,
    level,
    pairs: pairs.count,
    unpaired,
    onlyBaseline,
    onlyCandidate,
    mcnemarP,
    overTasks,
    overSuite,
    verdict,
    ...(least === undefined ? {} : { detectable: least }),
    correction,
    tasks,
    canFindRegressions,
  };
}

function compareTasks(
  baseline: Report,
  candidate: Report,
  correction: Correction,
  alpha: number,
): Pick<Comparison, "tasks" | "canFindRegressions"> {
  const before = finishedByTask(baseline);
  const after = finishedByTask(candidate);
  const countOf = (trials: ReturnType<typeof before.get>) => ({
    passes: (trials ?? []).reduce((sum, trial) => sum + passOf(trial), 0),
    trials: trials?.length ?? 0,
  });
  const rows = candidate.tasks
    .map(({ id, title }) => ({
      id,
      title,
      baseline: countOf(before.get(id)),
      candidate: countOf(after.get(id)),
    }))
    .filter((row) => row.baseline.trials > 0 && row.candidate.trials > 0);
  const test = (was: number, is: number, row: (typeof rows)[number]): number =>
    fisherExact(
      { successes: was, trials: row.baseline.trials },
      { successes: is, trials: row.candidate.trials },
      "less",
    ).pValue;
  const correct = correction === "holm" ? holm : benjaminiHochberg;
  const pValues = rows.map((row) =>
    test(row.baseline.passes, row.candidate.passes, row),
  );
  const adjusted = correct(pValues);
  // The best case for finding one: a single task that broke completely.
  const canFindRegressions = rows.some(
    (row) => test(row.baseline.trials, 0, row) * rows.length <= alpha,
  );
  return {
    canFindRegressions,
    tasks: rows.map((row, index) => ({
      ...row,
      pValue: pValues[index] as number,
      adjusted: adjusted[index] as number,
      regressed: (adjusted[index] as number) <= alpha,
    })),
  };
}
