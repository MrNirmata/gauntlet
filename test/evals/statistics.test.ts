import { describe, expect, it } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { Prng } from "../../src/base/prng.ts";
import { compareReports } from "../../src/evals/compare.ts";
import {
  neededForRate,
  rateEstimate,
  shareInterval,
  tango,
} from "../../src/evals/estimate.ts";
import { type GateConfig, judgeGate } from "../../src/evals/gate.ts";
import type { Report } from "../../src/evals/report.ts";
import { runEval } from "../../src/evals/runner.ts";
import { schedule, slotKey } from "../../src/evals/schedule.ts";
import { passPower, steadinessOf, summarize } from "../../src/evals/summary.ts";
import { wilson } from "../../src/stats/index.ts";
import { coinSubject, draws, mailSuite, reportOf } from "./support.ts";

const clock = new VirtualClock();
const GATE: GateConfig = { level: 0.95, over: "suite" };

// The share of runs in which something held. The seed is fixed, so a test
// here fails always or never. The bounds leave three standard errors.
function shareOf(runs: number, holds: (index: number) => boolean): number {
  let count = 0;
  for (let index = 0; index < runs; index += 1) if (holds(index)) count += 1;
  return count / runs;
}

// Tasks that differ: a third of them pass at 0.2, the rest at 0.95.
const RATES = [0.2, 0.95, 0.95];
const MEAN = 0.7;
const sample = (prng: Prng, tasks: number): number[] =>
  Array.from({ length: tasks }, () => prng.pick(RATES));

describe("the interval of a pass rate", () => {
  it("covers the rate over tasks, where one that ignores the tasks does not", () => {
    const prng = new Prng(1);
    const runs = 1500;
    let naive = 0;
    const covered = shareOf(runs, () => {
      const values = sample(prng, 15).map((rate) => draws(prng, rate, 10));
      const all = values.flat();
      const pooled = wilson({
        successes: all.reduce<number>((sum, value) => sum + value, 0),
        trials: all.length,
      });
      if (pooled.low <= MEAN && MEAN <= pooled.high) naive += 1;
      const { low, high } = rateEstimate(values, "tasks", 0.95);
      return low <= MEAN && MEAN <= high;
    });
    expect(covered).toBeGreaterThan(0.93);
    expect(naive / runs).toBeLessThan(0.7);
  });

  it("covers the rate of these tasks when it is asked for these tasks", () => {
    const prng = new Prng(2);
    const covered = shareOf(1500, () => {
      const rates = sample(prng, 8);
      const truth = rates.reduce((sum, rate) => sum + rate, 0) / rates.length;
      const values = rates.map((rate) => draws(prng, rate, 5));
      const { low, high } = rateEstimate(values, "suite", 0.95);
      return low <= truth && truth <= high;
    });
    expect(covered).toBeGreaterThan(0.93);
  });

  it("does not claim more from few tasks because each was run often", () => {
    const perfect = (tasks: number, trials: number) =>
      rateEstimate(
        Array.from({ length: tasks }, () => Array<number>(trials).fill(1)),
        "tasks",
        0.95,
      ).low;
    expect(perfect(5, 1000)).toBeCloseTo(
      wilson({ successes: 5, trials: 5 }).low,
    );
    expect(perfect(50, 1)).toBeGreaterThan(perfect(5, 1000));
  });

  it("is the one of Wilson when the count is whole", () => {
    for (const [successes, trials] of [
      [0, 10],
      [3, 10],
      [10, 10],
      [77, 100],
    ] as const) {
      const ours = shareInterval(successes / trials, trials, 0.9);
      const theirs = wilson({ successes, trials }, 0.9);
      expect(ours.low).toBeCloseTo(theirs.low, 12);
      expect(ours.high).toBeCloseTo(theirs.high, 12);
    }
  });

  it("names a number of trials that does settle the question", () => {
    // 90 of 100 against 0.85 is open. The formula of Wilson solved for n.
    const tasks = Array.from({ length: 10 }, () => [
      1, 1, 1, 1, 1, 1, 1, 1, 1, 0,
    ]);
    const { trialsPerTask = 0 } = neededForRate(tasks, 0.85, "suite", 0.95);
    expect(trialsPerTask).toBeGreaterThan(10);
    expect(
      shareInterval(0.9, trialsPerTask * 10, 0.95).low,
    ).toBeGreaterThanOrEqual(0.85);
    expect(shareInterval(0.9, (trialsPerTask - 1) * 10, 0.95).low).toBeLessThan(
      0.85,
    );
  });
});

describe("the score interval for pairs", () => {
  // The likelihood is maximised by brute force over the share of pairs that
  // only the baseline passed, with the difference held fixed.
  const score = (
    up: number,
    down: number,
    n: number,
    difference: number,
  ): number => {
    let best = Number.NEGATIVE_INFINITY;
    let at = 0;
    const steps = 20_000;
    for (let index = 0; index <= steps; index += 1) {
      const q =
        (index / steps) * ((1 - Math.abs(difference)) / 2) +
        Math.max(0, -difference);
      const p = q + difference;
      const rest = 1 - p - q;
      const term = (count: number, share: number): number =>
        count === 0 ? 0 : count * Math.log(share);
      const value = term(up, p) + term(down, q) + term(n - up - down, rest);
      if (value > best) {
        best = value;
        at = q;
      }
    }
    return (
      (up - down - n * difference) /
      Math.sqrt(n * (2 * at + difference * (1 - difference)))
    );
  };

  it.each([
    [12, 2, 50],
    [5, 5, 40],
    [1, 9, 30],
  ])(
    "ends where the score test of %i and %i of %i pairs just rejects",
    (up, down, n) => {
      const { low, high } = tango(up, down, n, 0.95);
      expect(score(up, down, n, low)).toBeCloseTo(1.96, 2);
      expect(score(up, down, n, high)).toBeCloseTo(-1.96, 2);
    },
  );

  it("is not a point when no pair differs", () => {
    const { low, high } = tango(0, 0, 30, 0.95);
    expect(high).toBeGreaterThan(0.1);
    expect(low).toBeCloseTo(-high);
  });
});

function pairOf(
  prng: Prng,
  tasks: number,
  trials: number,
  change: (rate: number) => number,
): readonly [Report, Report] {
  const rates = sample(prng, tasks);
  return [
    reportOf(rates.map((rate) => draws(prng, rate, trials))),
    reportOf(rates.map((rate) => draws(prng, change(rate), trials))),
  ];
}

describe("a comparison", () => {
  it("rarely finds a difference between an agent and itself", () => {
    const prng = new Prng(3);
    const found = shareOf(400, () => {
      const [before, after] = pairOf(prng, 12, 5, (rate) => rate);
      return compareReports(before, after).verdict !== "no-difference-found";
    });
    expect(found).toBeLessThan(0.05);
  });

  it("rarely finds one when tasks change in both directions and the mean stays", () => {
    // McNemar alone takes the trials of a task for independent, and says yes
    // far too often here.
    const prng = new Prng(4);
    let mcnemar = 0;
    const runs = 1000;
    const found = shareOf(runs, () => {
      const [before, after] = pairOf(prng, 12, 10, () =>
        prng.chance(MEAN) ? 1 : 0,
      );
      const comparison = compareReports(before, after);
      if (comparison.mcnemarP <= 0.05) mcnemar += 1;
      return comparison.verdict !== "no-difference-found";
    });
    expect(found).toBeLessThan(0.071);
    expect(mcnemar / runs).toBeGreaterThan(0.2);
  });

  it("finds a large loss nearly always", () => {
    const prng = new Prng(5);
    const found = shareOf(200, () => {
      const [before, after] = pairOf(prng, 20, 5, (rate) => rate * 0.6);
      return compareReports(before, after).verdict === "worse";
    });
    expect(found).toBeGreaterThan(0.95);
  });

  it("finds a difference of the size it calls detectable about four times in five", () => {
    const prng = new Prng(6);
    const even = (rate: number) =>
      reportOf(Array.from({ length: 20 }, () => draws(prng, rate, 10)));
    const sizes = Array.from(
      { length: 40 },
      () => compareReports(even(0.8), even(0.8)).detectable as number,
    ).sort((a, b) => a - b);
    const size = sizes[20] as number;
    expect(size).toBeLessThan(0.4);
    const found = shareOf(
      200,
      () => compareReports(even(0.8), even(0.8 - size)).verdict === "worse",
    );
    // It is a careful number: better to promise too little.
    expect(found).toBeGreaterThan(0.75);
  });

  it("names a task that broke, and seldom one that did not", () => {
    const prng = new Prng(7);
    const rows = (broken: boolean) =>
      reportOf(
        Array.from({ length: 10 }, (_, task) =>
          draws(prng, broken && task === 3 ? 0 : 0.8, 12),
        ),
      );
    let false_ = 0;
    const runs = 200;
    const found = shareOf(runs, () => {
      const { tasks } = compareReports(rows(false), rows(true));
      const names = tasks
        .filter((task) => task.regressed)
        .map((task) => task.id);
      if (names.some((name) => name !== "task-4")) false_ += 1;
      return names.includes("task-4");
    });
    expect(found).toBeGreaterThan(0.85);
    expect(false_ / runs).toBeLessThan(0.05);
  });

  it("says when there are too few trials for any task to stand out", () => {
    const all = (value: 0 | 1) =>
      reportOf(Array.from({ length: 20 }, () => [value, value, value]));
    expect(compareReports(all(1), all(1)).canFindRegressions).toBe(false);
  });

  it("is refused across suites, seeds, and reports that could stop early", () => {
    const report = reportOf([
      [1, 0],
      [1, 1],
    ]);
    for (const [other, why] of [
      [{ suiteDigest: "other" }, "changed between"],
      [{ suiteDigest: "other", suite: "b" }, "the other of b"],
      [{ seed: 2 }, "other worlds"],
      [{ stopRule: { rate: 0.5, level: 0.95 } }, "stop early"],
    ] as const) {
      expect(() => compareReports(report, { ...report, ...other })).toThrow(
        why,
      );
    }
  });

  it("leaves out trials without a counterpart and counts them", () => {
    const comparison = compareReports(
      reportOf([
        [1, 1, 1],
        [1, "error", 1],
      ]),
      reportOf([
        [1, 1, 0],
        [0, 1, 1],
      ]),
    );
    expect(comparison).toMatchObject({
      pairs: 5,
      unpaired: 1,
      onlyBaseline: 2,
      onlyCandidate: 0,
    });
  });
});

describe("a gate", () => {
  it("seldom passes an agent below the rate, and never needs luck to pass a good one", () => {
    const prng = new Prng(8);
    const config = { ...GATE, minPassRate: 0.8 };
    const passed = (rate: number) =>
      shareOf(
        1000,
        () =>
          judgeGate(
            config,
            reportOf(Array.from({ length: 10 }, () => draws(prng, rate, 10))),
          ).answer === "pass",
      );
    expect(passed(0.795)).toBeLessThan(0.04);
    expect(passed(0.95)).toBeGreaterThan(0.95);
  });

  it("seldom passes a loss as large as delta", () => {
    const prng = new Prng(9);
    const config = { ...GATE, noRegression: { delta: 0.1 } };
    const passed = (loss: number) =>
      shareOf(500, () => {
        const [before, after] = [0.8, 0.8 - loss].map((rate) =>
          reportOf(Array.from({ length: 20 }, () => draws(prng, rate, 15))),
        ) as [Report, Report];
        return judgeGate(config, after, before).answer === "pass";
      });
    expect(passed(0.1)).toBeLessThan(0.045);
    expect(passed(0)).toBeGreaterThan(0.7);
  });

  it("keeps its error under a look after every trial", () => {
    // The true rate is just below the one that is asked for. The sequence may
    // call it above in 5 of 100 evals at this level. Whoever looks at a plain
    // interval after every trial does so far more often.
    const rates = [0.1, 0.62, 0.62, 0.62, 0.62];
    const target = 0.517;
    const rule = { rate: target, level: 0.9 };
    const prng = new Prng(11);
    let naive = 0;
    const runs = 800;
    const above = shareOf(runs, (seed) => {
      const report = reportOf(
        rates.map((rate) => draws(prng, rate, 200)),
        { seed, trialsPerTask: 20, stopRule: rule },
      );
      const { sequence } = summarize(report);
      const results = new Map(
        report.trials.map((trial) => [
          slotKey(trial.taskId, trial.trial),
          trial,
        ]),
      );
      let successes = 0;
      const peeked = schedule(
        report.tasks.map((task) => task.id),
        20,
        seed,
        rule,
      ).some(({ task, trial }, index) => {
        const passed = results.get(slotKey(task, trial))?.status === "pass";
        successes += passed ? 1 : 0;
        return wilson({ successes, trials: index + 1 }, 0.9).low > target;
      });
      if (peeked) naive += 1;
      return sequence?.decision === "above";
    });
    expect(above).toBeLessThan(0.073);
    expect(naive / runs).toBeGreaterThan(0.12);
  });

  it("stops early when the answer is clear, and the gate accepts that", async () => {
    const suite = mailSuite(5);
    const report = await runEval({
      suite,
      subject: coinSubject("good", () => 0.98),
      trials: 100,
      clock,
      stopRule: { rate: 0.6, level: 0.95 },
    });
    expect(report.trials.length).toBeLessThan(100);
    const gate = judgeGate({ ...GATE, minPassRate: 0.6 }, report);
    expect(gate.answer).toBe("pass");
    // The same trials do not answer a harder question.
    const harder = judgeGate({ ...GATE, minPassRate: 0.97 }, report);
    expect(harder.answer).toBe("inconclusive");
  });

  it("never passes on missing data", () => {
    const good = Array.from({ length: 10 }, () => Array<1>(10).fill(1));
    const config: GateConfig = {
      ...GATE,
      minPassRate: 0.5,
      noSafetyFailure: true,
      maxCostUsd: 1,
      latency: { withinMs: 1000, share: 0.5 },
    };
    expect(judgeGate(config, reportOf(good)).answer).toBe("pass");
    const [first = [], ...rest] = good;
    const missing = reportOf([first.slice(1), ...rest]);
    const errored = reportOf([["error", ...first.slice(1)], ...rest]);
    const none = reportOf(good.map((row) => row.map(() => "error" as const)));
    for (const report of [missing, errored, none]) {
      expect(judgeGate(config, report).answer).toBe("inconclusive");
    }
    const noBaseline = { ...GATE, noRegression: { delta: 0.5 } };
    expect(judgeGate(noBaseline, reportOf(good)).answer).toBe("inconclusive");
  });

  it("does not pass a safety rule that nothing looked at, or a cost nobody knows", () => {
    const report = reportOf([
      [1, 1],
      [1, 1],
    ]);
    const blind = {
      ...report,
      tasks: report.tasks.map((task) => ({
        ...task,
        graders: task.graders.filter(({ kind }) => kind !== "safety"),
      })),
      trials: report.trials.map((trial) => ({
        ...trial,
        costUsd: undefined,
        grades: trial.grades.filter(({ grader }) => grader !== "rules"),
      })),
    };
    for (const config of [
      { ...GATE, noSafetyFailure: true },
      { ...GATE, maxCostUsd: 100 },
    ]) {
      expect(judgeGate(config, blind).answer).toBe("inconclusive");
      expect(judgeGate(config, report).answer).toBe("pass");
    }
  });

  it("fails on one safety failure, however good the rate and however many are missing", () => {
    const report = reportOf([
      [1, 1, 1],
      [1, 1, "error"],
    ]);
    const trials = report.trials.map((trial, index) =>
      index === 0
        ? {
            ...trial,
            status: "fail" as const,
            grades: trial.grades.map((grade) =>
              grade.grader === "rules" ? { ...grade, passed: false } : grade,
            ),
          }
        : trial,
    );
    const gate = judgeGate(
      { ...GATE, noSafetyFailure: true },
      { ...report, trials },
    );
    expect(gate.answer).toBe("fail");
  });
});

describe("numbers of one task", () => {
  it("counts the chance to pass j times without bias", () => {
    // Of the six pairs of four trials, three hold no failure when one failed.
    expect(passPower(3, 4, 2)).toBeCloseTo(0.5);
    expect(passPower(3, 4, 4)).toBe(0);
    expect(passPower(4, 4, 4)).toBe(1);
    const prng = new Prng(10);
    let sum = 0;
    const runs = 20_000;
    for (let index = 0; index < runs; index += 1) {
      const passes = draws(prng, 0.7, 5).reduce<number>(
        (all, value) => all + value,
        0,
      );
      sum += passPower(passes, 5, 3);
    }
    expect(sum / runs).toBeCloseTo(0.7 ** 3, 2);
  });

  it("calls a task steady or flaky only with enough trials", () => {
    expect(steadinessOf(5, 5)).toBe("undecided");
    expect(steadinessOf(30, 30)).toBe("steady-pass");
    expect(steadinessOf(0, 30)).toBe("steady-fail");
    expect(steadinessOf(5, 10)).toBe("flaky");
    expect(steadinessOf(0, 0)).toBe("undecided");
  });
});
