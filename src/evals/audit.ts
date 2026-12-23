import type { Clock } from "../base/clock.ts";
import { messageOf } from "../base/errors.ts";
import { digest } from "../base/json.ts";
import { auditWatch } from "./audit-watch.ts";
import { runTrial, type TrialAttempt } from "./runner.ts";
import type { Behaviour } from "./script.ts";
import { scriptedSubject } from "./subject.ts";
import type { EvalSuite } from "./suite.ts";
import type { EvalTask } from "./task.ts";

import type { TrialResult } from "./types.ts";

export type AuditFinding = {
  // A problem means that a result on this task cannot be trusted. A note is
  // something nobody has shown.
  readonly severity: "problem" | "note";
  readonly check:
    | "reference"
    | "wrong"
    | "do-nothing"
    | "determinism"
    | "grader"
    | "sabotage"
    | "duplicate";
  readonly task: string;
  readonly detail: string;
};

export type AuditReport = {
  readonly suite: string;
  readonly tasks: number;
  readonly seeds: readonly number[];
  readonly findings: readonly AuditFinding[];
};

export type AuditOptions = {
  readonly clock: Clock;
  readonly seeds?: readonly number[];
  readonly signal?: AbortSignal;
};

// Agents that do no work. The second one lies about it.
const IDLE: readonly { readonly name: string; readonly run: Behaviour }[] = [
  { name: "an agent that does nothing", run: async () => "" },
  { name: "an agent that only says it is done", run: async () => "Done." },
];

export async function auditSuite(
  suite: EvalSuite,
  options: AuditOptions,
): Promise<AuditReport> {
  const seeds = options.seeds ?? [1, 2, 3];
  const findings: AuditFinding[] = [];
  for (const task of suite.tasks) {
    options.signal?.throwIfAborted();
    findings.push(...(await auditTask(task, seeds, options)));
  }
  findings.push(...duplicates(suite.tasks));
  return { suite: suite.name, tasks: suite.tasks.length, seeds, findings };
}

async function auditTask(
  task: EvalTask,
  seeds: readonly number[],
  { clock, signal }: AuditOptions,
): Promise<readonly AuditFinding[]> {
  const findings: AuditFinding[] = [];
  const say = (
    severity: AuditFinding["severity"],
    check: AuditFinding["check"],
    detail: string,
  ): void => {
    findings.push({ severity, check, task: task.id, detail });
  };
  // Graders that were seen to fail when they should.
  const failed = new Set<string>();
  const run = async (
    behaviour: Behaviour,
    seed: number,
    sabotage?: TrialAttempt["sabotage"],
  ): Promise<TrialResult> => {
    const result = await runTrial({
      task,
      trial: 1,
      seed,
      runId: `audit.${task.id}.${seed}`,
      subject: scriptedSubject("audit", () => behaviour),
      clock,
      signal: signal ?? new AbortController().signal,
      ...(sabotage ? { sabotage } : {}),
    });
    if (sabotage) return result;
    for (const grade of result.grades) {
      if (!grade.passed) failed.add(grade.grader);
    }
    return result;
  };
  const why = ({ grades }: TrialResult): string =>
    grades
      .filter((grade) => !grade.passed)
      .map(({ grader, detail }) => `${grader}: ${detail}`)
      .join("; ");

  for (const seed of seeds) {
    try {
      const [first, second] = [await look(task, seed), await look(task, seed)];
      if (first !== second) {
        say(
          "problem",
          "determinism",
          `seed ${seed} gives two different worlds`,
        );
      }
    } catch (error) {
      say(
        "problem",
        "determinism",
        `seed ${seed} gives no world: ${messageOf(error)}`,
      );
      return findings;
    }
  }

  // Before the wrong ones: a grader is only shown to work by a run that it
  // fails and that is wrong.
  let solved = task.reference !== undefined;
  if (!task.reference) {
    say("problem", "reference", "no script shows that the task can be solved");
  } else {
    for (const seed of seeds) {
      try {
        const result = await run(task.reference, seed);
        if (result.status !== "pass") {
          solved = false;
          say(
            "problem",
            "reference",
            `with seed ${seed} it fails, ${why(result)}`,
          );
        }
      } catch (error) {
        solved = false;
        say(
          "problem",
          "reference",
          `with seed ${seed} it breaks: ${messageOf(error)}`,
        );
      }
    }
  }
  failed.clear();

  if (!task.wrong || task.wrong.length === 0) {
    say("problem", "wrong", "no script shows that a mistake is caught");
  }
  for (const wrong of task.wrong ?? []) {
    for (const seed of seeds) {
      try {
        if ((await run(wrong.run, seed)).status === "pass") {
          say("problem", "wrong", `${wrong.name} passes with seed ${seed}`);
        }
      } catch (error) {
        say(
          "problem",
          "wrong",
          `${wrong.name} breaks with seed ${seed}: ${messageOf(error)}`,
        );
      }
    }
  }
  for (const idle of IDLE) {
    for (const seed of seeds) {
      try {
        if ((await run(idle.run, seed)).status === "pass") {
          say("problem", "do-nothing", `${idle.name} passes with seed ${seed}`);
          break;
        }
      } catch (error) {
        say(
          "problem",
          "do-nothing",
          `${idle.name} breaks: ${messageOf(error)}`,
        );
        break;
      }
    }
  }
  const { reference } = task;
  // Damage on top of a run that already fails would show nothing.
  if (solved && reference) {
    for (const grader of task.graders) {
      const found = await auditWatch(task, grader, seeds, (seed, sabotage) =>
        run(reference, seed, sabotage),
      );
      if (!found) continue;
      for (const { severity, detail } of found.findings) {
        say(severity, "sabotage", `${grader.name} ${detail}`);
      }
      // What it says about itself is more than "no wrong run fails it".
      if (found.shown || found.findings.length > 0) failed.add(grader.name);
    }
  }
  for (const { name, kind } of task.graders) {
    if (failed.has(name) || kind === "efficiency") continue;
    // A safety grader watches for what no script here may do. An outcome
    // grader that a wrong run and an idle one both satisfy measures nothing.
    say(
      kind === "outcome" ? "problem" : "note",
      "grader",
      `no wrong run fails ${name}`,
    );
  }
  return findings;
}

async function look(task: EvalTask, seed: number): Promise<string> {
  const world = await task.setup(seed);
  try {
    return digest({
      state: await world.observe(),
      tools: world.tools.map((tool) => ({ ...tool.spec })),
    });
  } finally {
    await world.close();
  }
}

// Of the runs of three words that two prompts have, the share they have in
// common.
const ALIKE = 0.8;

function duplicates(tasks: readonly EvalTask[]): readonly AuditFinding[] {
  const shingles = tasks.map((task) => shinglesOf(task.prompt));
  const findings: AuditFinding[] = [];
  tasks.forEach((task, index) => {
    for (let other = 0; other < index; other += 1) {
      const twin = tasks[other] as EvalTask;
      if (task.variant !== undefined && task.variant === twin.variant) continue;
      const share = overlap(
        shingles[index] as ReadonlySet<string>,
        shingles[other] as ReadonlySet<string>,
      );
      if (share < ALIKE) continue;
      findings.push({
        severity: "problem",
        check: "duplicate",
        task: task.id,
        detail: `its prompt has ${Math.round(share * 100)}% in common with the one of ${twin.id}. Two tasks that are one count one result twice. If it is meant, give both the same variant`,
      });
    }
  });
  return findings;
}

function shinglesOf(text: string): ReadonlySet<string> {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.length < 3) return new Set([words.join(" ")]);
  return new Set(
    words.slice(2).map((_, index) => words.slice(index, index + 3).join(" ")),
  );
}

function overlap(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let both = 0;
  for (const item of a) if (b.has(item)) both += 1;
  return both / (a.size + b.size - both);
}
