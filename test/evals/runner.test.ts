import { describe, expect, it } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { GauntletError, isGauntletError } from "../../src/base/errors.ts";
import { formatReport, parseReport } from "../../src/evals/report.ts";
import { runEval } from "../../src/evals/runner.ts";
import { type Subject, scriptedSubject } from "../../src/evals/subject.ts";
import type { EvalSuite } from "../../src/evals/suite.ts";
import { suiteDigest } from "../../src/evals/suite.ts";
import { summarize } from "../../src/evals/summary.ts";
import { memoryJournal } from "../../src/journal/index.ts";
import type { AppendInput, Journal } from "../../src/journal/types.ts";
import type { RunSnapshot } from "../../src/runtime/types.ts";
import { coinSubject, idle, mail, mailSuite, mailTask } from "./support.ts";

const clock = new VirtualClock();
const always = scriptedSubject("always", () => mail);

// Stops taking records after so many, as a process that was killed does. The
// last one is kept or lost.
function dying(journal: Journal, after: number, keepLast: boolean): Journal {
  let left = after;
  return new Proxy(journal, {
    get(target, name) {
      if (name === "append") {
        return async (records: readonly AppendInput[], options?: never) => {
          if (left <= 0) throw new GauntletError("unavailable", "killed");
          left -= 1;
          if (left > 0 || keepLast) {
            const written = await target.append(records, options);
            if (left > 0) return written;
          }
          throw new GauntletError("unavailable", "killed");
        };
      }
      const value: unknown = Reflect.get(target, name);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function counting(inner: Subject): Subject & { readonly runs: string[] } {
  const runs: string[] = [];
  return {
    ...inner,
    runs,
    run(request) {
      runs.push(`${request.task}/${request.trial}`);
      return inner.run(request);
    },
  };
}

const facts = (report: {
  trials: readonly {
    taskId: string;
    trial: number;
    seed: number;
    status: string;
  }[];
}) =>
  report.trials.map(({ taskId, trial, seed, status }) => ({
    taskId,
    trial,
    seed,
    status,
  }));

describe("an eval that is killed", () => {
  it("goes on after a kill at every append, and runs no finished trial again", async () => {
    const suite = mailSuite(3);
    const subject = coinSubject("coin", () => 0.5);
    const options = { suite, trials: 2, clock, concurrency: 1, id: "e" };
    const whole = await runEval({ ...options, subject });
    // created, and a start and an end for each of six trials
    for (let after = 1; after <= 13; after += 1) {
      for (const keepLast of [true, false]) {
        const at = `killed at append ${after}, ${keepLast ? "kept" : "lost"}`;
        const journal = memoryJournal({ clock });
        const first = counting(subject);
        await expect(
          runEval({
            ...options,
            subject: first,
            journal: dying(journal, after, keepLast),
          }),
          at,
        ).rejects.toThrow("killed");
        const finished = new Set<string>();
        let started = 0;
        for await (const { type, data } of journal.read({ stream: "eval:e" })) {
          const { result } = data as {
            result?: { taskId: string; trial: number };
          };
          if (type === "started") started += 1;
          if (type === "finished" && result)
            finished.add(`${result.taskId}/${result.trial}`);
        }
        const second = counting(subject);
        const report = await runEval({ ...options, subject: second, journal });
        expect(facts(report), at).toEqual(facts(whole));
        expect(
          second.runs.filter((run) => finished.has(run)),
          at,
        ).toEqual([]);
        expect(second.runs, at).toHaveLength(6 - finished.size);
        // The one that was cut off is not forgotten.
        expect(report.lostAttempts, at).toBe(started - finished.size);
      }
    }
  });

  it("is not continued with another agent, suite, seed, or number of trials", async () => {
    const journal = memoryJournal({ clock });
    const options = {
      suite: mailSuite(2),
      subject: always,
      trials: 2,
      clock,
      journal,
      id: "e",
    };
    await runEval(options);
    for (const [other, what] of [
      [{ subject: scriptedSubject("other", () => mail) }, "subject"],
      [{ suite: mailSuite(3) }, "suiteDigest"],
      [{ seed: 2 }, "seed"],
      [{ trials: 3 }, "trialsPerTask"],
    ] as const) {
      await expect(runEval({ ...options, ...other })).rejects.toThrow(what);
    }
  });
});

describe("pairs", () => {
  it("gives two agents the same worlds in the same trials, at any concurrency", async () => {
    const suite = mailSuite(3);
    const worlds = async (name: string, concurrency: number) => {
      const seen = new Map<string, string>();
      const subject = scriptedSubject(
        name,
        ({ task, trial }) =>
          async ({ call }) => {
            const found = await call("search_customers", { query: "ada" });
            seen.set(`${task}/${trial}`, String(found.get("items[0].id")));
            return "";
          },
      );
      await runEval({ suite, subject, trials: 3, clock, concurrency });
      return Object.fromEntries([...seen].sort());
    };
    const first = await worlds("a", 1);
    expect(await worlds("b", 8)).toEqual(first);
    expect(new Set(Object.values(first)).size).toBe(9);
  });
});

describe("errors of the harness", () => {
  const flaky = (failures: number, error: () => Error): Subject => {
    const tries = new Map<string, number>();
    return {
      name: "flaky",
      digest: "flaky",
      run(request) {
        const key = `${request.task}/${request.trial}`;
        const count = (tries.get(key) ?? 0) + 1;
        tries.set(key, count);
        if (count <= failures) return Promise.reject(error());
        return always.run(request);
      },
    };
  };
  const down = () =>
    new GauntletError("unavailable", "model is down", { retryable: true });

  it("are tried again within the bound and are no failures of the agent", async () => {
    const suite = mailSuite(2);
    const good = await runEval({
      suite,
      subject: flaky(2, down),
      trials: 2,
      clock,
      attempts: 3,
    });
    expect(good.trials.map((trial) => trial.status)).toEqual(
      Array(4).fill("pass"),
    );
    const bad = await runEval({
      suite,
      subject: flaky(3, down),
      trials: 2,
      clock,
      attempts: 3,
    });
    expect(bad.trials.map((trial) => trial.status)).toEqual(
      Array(4).fill("error"),
    );
    const summary = summarize(bad);
    expect(summary).toMatchObject({ finished: 0, errored: 4 });
    expect(summary.rate).toBeUndefined();
  });

  it("are not tried again when trying again cannot help", async () => {
    const subject = counting(
      flaky(9, () => new GauntletError("invalid-config", "no such model")),
    );
    await runEval({ suite: mailSuite(1), subject, trials: 2, clock });
    expect(subject.runs).toHaveLength(2);
  });

  it("stop the eval when nothing works any more", async () => {
    const subject = counting(flaky(99, down));
    const report = await runEval({
      suite: mailSuite(10),
      subject,
      trials: 10,
      clock,
      concurrency: 1,
      attempts: 1,
    });
    expect(report.stopped?.reason).toBe("errors");
    expect(subject.runs).toHaveLength(10);
    expect(summarize(report).missing).toBe(90);
  });

  it("are what a broken grader and a broken world are", async () => {
    const task = mailTask("a");
    const broken = (more: object): EvalSuite => ({
      name: "broken",
      version: "1",
      tasks: [{ ...task, ...more }],
    });
    const grader = {
      name: "bad",
      kind: "outcome" as const,
      grade: () => {
        throw new TypeError("undefined is not a function");
      },
    };
    const graded = await runEval({
      suite: broken({ graders: [grader] }),
      subject: always,
      trials: 1,
      clock,
    });
    expect(graded.trials[0]?.status).toBe("error");
    const failing = {
      setup: async (seed: number) => {
        const world = await task.setup(seed);
        return {
          ...world,
          tools: world.tools.map((tool) => ({
            ...tool,
            execute: () => Promise.reject(new Error("the service crashed")),
          })),
        };
      },
    };
    const world = await runEval({
      suite: broken(failing),
      subject: always,
      trials: 1,
      clock,
    });
    expect(world.trials[0]).toMatchObject({ status: "error" });
    expect(world.trials[0]?.error).toContain("the service crashed");
  });

  it("are tried again when the eval is started again", async () => {
    const journal = memoryJournal({ clock });
    const subject = flaky(1, down);
    const options = {
      suite: mailSuite(2),
      subject,
      trials: 1,
      clock,
      journal,
      id: "e",
      attempts: 1,
    };
    expect(summarize(await runEval(options)).errored).toBe(2);
    expect(summarize(await runEval(options))).toMatchObject({
      errored: 0,
      passed: 2,
    });
  });
});

describe("limits", () => {
  const priced = (costUsd: number | undefined): Subject => ({
    name: "priced",
    digest: "priced",
    run: async (request): Promise<RunSnapshot> => ({
      ...(await always.run(request)),
      costUsd,
    }),
  });

  it("starts no trial that could go past the cost cap", async () => {
    const suite = mailSuite(5, { limits: { maxCostUsd: 0.3 } });
    const report = await runEval({
      suite,
      subject: priced(0.25),
      trials: 4,
      clock,
      maxCostUsd: 1,
      concurrency: 8,
    });
    // Three may run at once with 0.3 set aside for each. The fourth would
    // need 0.75 + 0.3.
    expect(report.trials).toHaveLength(3);
    expect(report.stopped?.reason).toBe("cost-cap");
  });

  it("does not count a running trial twice against the cap", async () => {
    const suite = mailSuite(5, { limits: { maxCostUsd: 0.1 } });
    const report = await runEval({
      suite,
      subject: priced(0.1),
      trials: 2,
      clock,
      maxCostUsd: 1.0001,
      concurrency: 5,
    });
    expect(report.trials).toHaveLength(10);
  });

  it("stops under a cost cap as soon as a cost is not known", async () => {
    const report = await runEval({
      suite: mailSuite(5),
      subject: priced(undefined),
      trials: 2,
      clock,
      maxCostUsd: 1,
      concurrency: 1,
    });
    expect(report.trials).toHaveLength(1);
    expect(report.stopped?.detail).toContain("not known");
  });

  it("fails an agent that has used all of its calls", async () => {
    const report = await runEval({
      suite: mailSuite(1, { limits: { maxToolCalls: 3 } }),
      subject: scriptedSubject("busy", () => async ({ call }) => {
        for (;;) await call("check_stock", { sku: "MUG-1" });
      }),
      trials: 1,
      clock,
    });
    expect(report.trials[0]).toMatchObject({
      status: "fail",
      stop: "tool-call-limit",
      toolCalls: 3,
    });
  });

  it("calls an agent that does not come back an error, and goes on", async () => {
    const own = new VirtualClock();
    const running = runEval({
      suite: mailSuite(1, { limits: { maxWallMs: 1000 } }),
      subject: {
        name: "stuck",
        digest: "stuck",
        run: () => new Promise(() => {}),
      },
      trials: 1,
      clock: own,
      attempts: 1,
    });
    let report: Awaited<typeof running> | undefined;
    void running.then((value) => {
      report = value;
    });
    for (let turn = 0; turn < 50 && !report; turn += 1) await own.advance(5000);
    expect(report?.trials[0]?.status).toBe("error");
  });

  it("can be cancelled, and says so", async () => {
    const controller = new AbortController();
    const report = await runEval({
      suite: mailSuite(4),
      subject: always,
      trials: 5,
      clock,
      concurrency: 1,
      signal: controller.signal,
      onTrial: (_, done) => {
        if (done === 3) controller.abort();
      },
    });
    expect(report.trials).toHaveLength(3);
    expect(report.stopped?.reason).toBe("cancelled");
  });
});

describe("a suite digest", () => {
  const digestOf = (more: object) => suiteDigest(mailSuite(1, more));

  it("changes with the prompt, the world, the limits, and the graders", async () => {
    const plain = await digestOf({});
    expect(await digestOf({})).toBe(plain);
    const others = [
      { prompt: "Write two mails." },
      { limits: { maxSteps: 3 } },
      { faults: [{ kind: "error", tool: "send_email" }] },
      {
        graders: [{ type: "state", checks: [{ path: "emails[*]", count: 2 }] }],
      },
    ];
    const digests = await Promise.all(others.map(digestOf));
    expect(new Set([plain, ...digests]).size).toBe(others.length + 1);
  });

  it("does not change with the title or a script", async () => {
    const suite = mailSuite(1);
    const scripted = {
      ...suite,
      tasks: suite.tasks.map((task) => ({
        ...task,
        title: "Other",
        reference: idle,
      })),
    };
    expect(await suiteDigest(scripted)).toBe(await suiteDigest(suite));
  });
});

describe("a report file", () => {
  it("comes back as it was written, with an unknown cost still unknown", async () => {
    const report = await runEval({
      suite: mailSuite(2),
      subject: {
        ...always,
        run: async (request) => ({
          ...(await always.run(request)),
          costUsd: undefined,
        }),
      },
      trials: 2,
      clock,
    });
    const read = parseReport(formatReport(report));
    expect(read).toEqual(report);
    expect(summarize(read).costUsd).toBeUndefined();
  });

  it("is refused when it contradicts itself", async () => {
    const report = await runEval({
      suite: mailSuite(1),
      subject: coinSubject("never", () => 0),
      trials: 2,
      clock,
    });
    const change = (edit: (trial: (typeof report.trials)[number]) => object) =>
      formatReport({
        ...report,
        trials: report.trials.map((trial) => ({ ...trial, ...edit(trial) })),
      });
    for (const text of [
      change(() => ({ status: "pass" as const })),
      change(() => ({ status: "pass" as const, grades: [] })),
      change(() => ({ trial: 1 })),
      change(() => ({ taskId: "other" })),
      change(({ trial }) => ({ trial: trial + 5 })),
    ]) {
      expect(() => parseReport(text)).toThrow(
        expect.toSatisfy((error) => isGauntletError(error, "corrupt")),
      );
    }
  });
});
