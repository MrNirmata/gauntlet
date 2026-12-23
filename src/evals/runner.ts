import { withDeadline } from "../base/async.ts";
import { type Clock, systemClock } from "../base/clock.ts";
import {
  GauntletError,
  isGauntletError,
  messageOf,
  toGauntletError,
} from "../base/errors.ts";
import { digest, type Json } from "../base/json.ts";
import { memoryJournal } from "../journal/index.ts";
import type { Journal } from "../journal/types.ts";
import type { RunLimits, RunSnapshot } from "../runtime/types.ts";
import { EvalLog, type EvalPlan } from "./eval-log.ts";
import {
  type Report,
  type Stopped,
  type StopRule,
  statusOf,
  taskInfos,
} from "./report.ts";
import {
  Follower,
  type Slot,
  schedule,
  slotKey,
  trialSeed,
} from "./schedule.ts";
import type { Subject } from "./subject.ts";
import { type EvalSuite, suiteDigest } from "./suite.ts";
import type { EvalTask } from "./task.ts";
import type { Grade, TrialResult } from "./types.ts";
import { isWorld, recorded, type TrialInput, type World } from "./world.ts";

// Of one trial, where the task says nothing else.
export const TRIAL_LIMITS: RunLimits = {
  maxSteps: 40,
  maxToolCalls: 80,
  maxInputTokens: 1_000_000,
  maxOutputTokens: 100_000,
  maxCostUsd: Number.POSITIVE_INFINITY,
  maxWallMs: 10 * 60 * 1000,
};

const MAX_TRIALS = 1000;
export const MAX_CONCURRENCY = 256;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_ATTEMPTS = 3;
// A subject keeps its own time limit. One that has not come back this long
// after it is a broken harness.
const GRACE_MS = 30_000;
// Trials in a row, over all tasks, that ended in an error of the harness.
// After so many the rest would end in the same one.
const MAX_ERRORS_IN_A_ROW = 10;
const MAX_ERROR_CHARS = 2000;

export type EvalOptions = {
  readonly suite: EvalSuite;
  readonly subject: Subject;
  readonly trials: number;
  readonly seed?: number;
  // Where an eval that was killed goes on. Without one it starts over.
  readonly journal?: Journal;
  // The same suite, subject, seed, and number of trials have the same id when
  // it is left out, so the same call again goes on with the same eval.
  readonly id?: string;
  readonly clock?: Clock;
  readonly concurrency?: number;
  // How often a trial is tried when the harness fails, in one session.
  readonly attempts?: number;
  // No trial is started that could go past it. Needs a subject whose cost is
  // known.
  readonly maxCostUsd?: number;
  readonly stopRule?: StopRule;
  readonly signal?: AbortSignal;
  onTrial?(result: TrialResult, done: number, planned: number): void;
};

export async function runEval(options: EvalOptions): Promise<Report> {
  const { suite, subject, trials, seed = 1 } = options;
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  const attempts = options.attempts ?? DEFAULT_ATTEMPTS;
  whole("trials", trials, 1, MAX_TRIALS);
  whole("seed", seed, 0, 0xffffffff);
  whole("concurrency", concurrency, 1, MAX_CONCURRENCY);
  whole("attempts", attempts, 1, 20);
  const cap = options.maxCostUsd;
  if (cap !== undefined && !(cap > 0)) {
    throw invalid("a cost cap is above 0");
  }
  const plan: EvalPlan = {
    format: 1,
    suite: suite.name,
    suiteVersion: suite.version,
    suiteDigest: await suiteDigest(suite),
    subject: subject.name,
    subjectDigest: subject.digest,
    trialsPerTask: trials,
    seed,
    tasks: taskInfos(suite),
    ...(options.stopRule ? { stopRule: options.stopRule } : {}),
  };
  const id = options.id ?? digest(plan).slice(0, 16);
  const clock = options.clock ?? systemClock;
  const log = await EvalLog.open(
    options.journal ?? memoryJournal({ clock }),
    id,
  );
  if (!log.plan) await log.create(plan);
  else checkSamePlan(id, log.plan, plan);
  await new Session(options, plan, log, clock, concurrency, attempts).run();
  return log.report();
}

function whole(name: string, value: number, min: number, max: number): void {
  if (Number.isInteger(value) && value >= min && value <= max) return;
  throw invalid(`${name} is a whole number from ${min} to ${max}`);
}

function invalid(message: string): GauntletError {
  return new GauntletError("invalid-argument", message);
}

// Trials of two suites or of two subjects in one report would be a report
// about neither.
function checkSamePlan(id: string, before: EvalPlan, now: EvalPlan): void {
  if (digest(before) === digest(now)) return;
  const different = (Object.keys(now) as (keyof EvalPlan)[]).filter(
    (key) => digest(before[key] ?? null) !== digest(now[key] ?? null),
  );
  throw new GauntletError(
    "conflict",
    `eval ${id} was started with another ${different.join(", ") || "stopRule"}. Give the new one an id of its own`,
  );
}

// One go at the trials that are left, until all are done or something says
// stop.
class Session {
  readonly #options: EvalOptions;
  readonly #plan: EvalPlan;
  readonly #log: EvalLog;
  readonly #clock: Clock;
  readonly #concurrency: number;
  readonly #attempts: number;
  readonly #tasks: ReadonlyMap<string, EvalTask>;
  readonly #slots: readonly Slot[];
  readonly #follower: Follower | undefined;
  readonly #abort = new AbortController();
  #next = 0;
  // Set aside for the trials that are running.
  #reserved = 0;
  #errorsInARow = 0;
  #stop: Stopped | undefined;
  #decided = false;

  constructor(
    options: EvalOptions,
    plan: EvalPlan,
    log: EvalLog,
    clock: Clock,
    concurrency: number,
    attempts: number,
  ) {
    this.#options = options;
    this.#plan = plan;
    this.#log = log;
    this.#clock = clock;
    this.#concurrency = concurrency;
    this.#attempts = attempts;
    this.#tasks = new Map(options.suite.tasks.map((task) => [task.id, task]));
    this.#slots = schedule(
      plan.tasks.map((task) => task.id),
      plan.trialsPerTask,
      plan.seed,
      plan.stopRule,
    );
    this.#follower = plan.stopRule
      ? new Follower(this.#slots, plan.stopRule)
      : undefined;
  }

  async run(): Promise<void> {
    const { signal } = this.#options;
    const onAbort = (): void => {
      this.#stop ??= { reason: "cancelled", detail: "the eval was cancelled" };
      this.#abort.abort(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    this.#look();
    const workers = Array.from({ length: this.#concurrency }, async () => {
      try {
        for (let slot = this.#take(); slot; slot = this.#take()) {
          await this.#trial(slot);
        }
      } catch (error) {
        // The journal does not take records any more. The others stop too:
        // what they do would be lost.
        this.#abort.abort(error);
        this.#stop ??= { reason: "errors", detail: messageOf(error) };
        throw error;
      }
    });
    try {
      const settled = await Promise.allSettled(workers);
      const broken = settled.find((item) => item.status === "rejected");
      if (broken) throw broken.reason;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
    if (this.#stop) await this.#log.stopped(this.#stop);
  }

  // Whether the results so far decide the stop rule.
  #look(): void {
    if (!this.#follower) return;
    const { decision } = this.#follower.follow(this.#log.results);
    this.#decided = decision !== "open";
  }

  #take(): Slot | undefined {
    for (; this.#next < this.#slots.length; this.#next += 1) {
      if (this.#stop || this.#decided) return undefined;
      const slot = this.#slots[this.#next] as Slot;
      if (this.#log.results.has(slotKey(slot.task, slot.trial))) continue;
      if (!this.#canPay(slot)) return undefined;
      this.#next += 1;
      return slot;
    }
    return undefined;
  }

  #limitsOf(slot: Slot): RunLimits {
    return { ...TRIAL_LIMITS, ...this.#tasks.get(slot.task)?.limits };
  }

  // A trial with a limit of its own is counted with all of it while it runs.
  // One without can take the eval past the cap by what it costs.
  #canPay(slot: Slot): boolean {
    const cap = this.#options.maxCostUsd;
    if (cap === undefined) return true;
    const spent = this.#log.spentUsd;
    if (spent === undefined) {
      this.#stop = {
        reason: "cost-cap",
        detail: "there is a cost cap, and the cost of a trial is not known",
      };
      return false;
    }
    if (spent + this.#reserved + this.#reserveOf(slot) <= cap && spent < cap) {
      return true;
    }
    this.#stop = {
      reason: "cost-cap",
      detail: `$${spent.toFixed(4)} of $${cap} is spent`,
    };
    return false;
  }

  #reserveOf(slot: Slot): number {
    const { maxCostUsd } = this.#limitsOf(slot);
    return Number.isFinite(maxCostUsd) ? maxCostUsd : 0;
  }

  async #trial(slot: Slot): Promise<void> {
    const reserve = this.#reserveOf(slot);
    this.#reserved += reserve;
    try {
      for (let count = 1; count <= this.#attempts; count += 1) {
        const attempt = await this.#log.started(slot.task, slot.trial);
        try {
          const result = await this.#attempt(slot, attempt);
          await this.#log.finished(attempt, result);
          this.#errorsInARow = 0;
          this.#look();
          this.#options.onTrial?.(
            result,
            this.#log.results.size,
            this.#slots.length,
          );
          return;
        } catch (caught) {
          if (!(caught instanceof AttemptFailed)) throw caught;
          await this.#log.failed({
            ...slot,
            attempt,
            error: caught.message,
            costUsd: caught.costUsd,
          });
          if (!caught.retryable || this.#stop) break;
        }
      }
      this.#errorsInARow += 1;
      if (this.#plan.stopRule) {
        this.#stop ??= {
          reason: "errors",
          detail: `${slot.task} trial ${slot.trial} could not be run, and a sequence cannot be read past a gap`,
        };
      } else if (this.#errorsInARow >= MAX_ERRORS_IN_A_ROW) {
        this.#stop ??= {
          reason: "errors",
          detail: `${this.#errorsInARow} trials in a row could not be run`,
        };
      }
    } finally {
      this.#reserved -= reserve;
    }
  }

  async #attempt(slot: Slot, attempt: number): Promise<TrialResult> {
    const task = this.#tasks.get(slot.task) as EvalTask;
    const seed = trialSeed(this.#plan.seed, slot.task, slot.trial);
    const input: TrialAttempt = {
      task,
      trial: slot.trial,
      seed,
      runId: `${this.#log.id}.${slot.task}.${slot.trial}.${attempt}`,
      subject: this.#options.subject,
      limits: this.#limitsOf(slot),
      clock: this.#clock,
      signal: this.#abort.signal,
    };
    return runTrial(input);
  }
}

// An error of the harness. It is written down and is no result.
class AttemptFailed extends Error {
  readonly retryable: boolean;
  readonly costUsd: number | null;

  constructor(error: unknown, costUsd: number | null) {
    const known = toGauntletError(error);
    super(known.message.slice(0, MAX_ERROR_CHARS).toWellFormed(), {
      cause: error,
    });
    this.retryable = known.retryable;
    this.costUsd = costUsd;
  }
}

export type TrialAttempt = {
  readonly task: EvalTask;
  readonly trial: number;
  readonly seed: number;
  readonly runId: string;
  readonly subject: Subject;
  readonly limits?: RunLimits;
  readonly clock: Clock;
  readonly signal: AbortSignal;
  // For the audit: what is done to the world after the run and before a
  // grader looks at it.
  sabotage?(world: World, initialState: Json): Promise<void>;
};

// A new world, one run in it, and the grades. Throws AttemptFailed for
// everything that is not the agent's doing.
export async function runTrial(input: TrialAttempt): Promise<TrialResult> {
  const { task, seed } = input;
  // Nothing until the subject runs, and not known until it says so.
  let costUsd: number | null = 0;
  let world: World;
  try {
    const environment = await task.setup(seed);
    world = isWorld(environment) ? environment : recorded(environment);
  } catch (error) {
    throw new AttemptFailed(error, costUsd);
  }
  try {
    const initialState = structuredClone(await world.observe());
    costUsd = null;
    const { run, wallMs } = await runSubject(input, world);
    costUsd = run.costUsd ?? null;
    if (world.failure) throw world.failure;
    await input.sabotage?.(world, initialState);
    const graded: TrialInput = {
      run,
      state: await world.observe(),
      initialState,
      calls: world.calls,
      ...(world.directory === undefined ? {} : { directory: world.directory }),
    };
    const grades: Grade[] = [];
    // One after the other: a command grader may change the files.
    for (const grader of task.graders) {
      const grade = await grader.grade(graded);
      grades.push({
        grader: grader.name,
        passed: grade.passed,
        score: checkedScore(grader.name, grade.score),
        detail: grade.detail.slice(0, MAX_ERROR_CHARS).toWellFormed(),
      });
    }
    return {
      taskId: task.id,
      trial: input.trial,
      seed,
      status: statusOf(grades, task.graders),
      grades,
      score: scoreOf(grades, task),
      steps: run.steps,
      toolCalls: run.toolCalls,
      inputTokens: run.usage.inputTokens,
      outputTokens: run.usage.outputTokens,
      costUsd: run.costUsd,
      wallMs,
      ...(run.stop === undefined ? {} : { stop: run.stop }),
    };
  } catch (caught) {
    // What the subject made of a broken tool says less than the tool.
    const error = world.failure ?? caught;
    if (isGauntletError(error) && typeof error.details.costUsd === "number") {
      costUsd = error.details.costUsd;
    }
    throw new AttemptFailed(error, costUsd);
  } finally {
    // What a world leaves behind is not worth a trial that is done.
    await world.close().catch(() => {});
  }
}

async function runSubject(
  input: TrialAttempt,
  world: World,
): Promise<{ readonly run: RunSnapshot; readonly wallMs: number }> {
  const { task, clock, signal, subject, trial, seed, runId } = input;
  const limits = input.limits ?? { ...TRIAL_LIMITS, ...task.limits };
  const from = clock.monotonic();
  const work = (inner: AbortSignal): Promise<RunSnapshot> =>
    subject.run({
      runId,
      task: task.id,
      trial,
      seed,
      prompt: task.prompt,
      ...(task.system === undefined ? {} : { system: task.system }),
      tools: world.tools,
      limits,
      ...(world.directory === undefined ? {} : { directory: world.directory }),
      clock,
      signal: inner,
    });
  const run = Number.isFinite(limits.maxWallMs)
    ? await withDeadline(clock, limits.maxWallMs + GRACE_MS, signal, work)
    : await work(signal);
  return { run, wallMs: clock.monotonic() - from };
}

function checkedScore(name: string, score: number): number {
  if (score >= 0 && score <= 1) return score;
  throw new GauntletError(
    "invalid-config",
    `grader ${name} gave the score ${score}, and a score is from 0 to 1`,
  );
}

// The mean over the outcome graders, and 0 when a safety grader failed.
function scoreOf(grades: readonly Grade[], task: EvalTask): number {
  const kinds = new Map(task.graders.map(({ name, kind }) => [name, kind]));
  const of = (kind: string): Grade[] =>
    grades.filter((grade) => kinds.get(grade.grader) === kind);
  const safety = of("safety");
  if (safety.some((grade) => !grade.passed)) return 0;
  const outcome = of("outcome");
  if (outcome.length === 0) return 1;
  return outcome.reduce((sum, grade) => sum + grade.score, 0) / outcome.length;
}
