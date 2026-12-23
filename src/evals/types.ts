import type { Json } from "../base/json.ts";
import type { RunLimits, RunSnapshot, Tool } from "../runtime/types.ts";

// A world a task runs in. Every trial gets a new one, built from the seed.
export type Environment = {
  readonly tools: readonly Tool[];
  // What a grader looks at after the run. It is read from the world and not
  // from what the agent says it did.
  observe(): Promise<Json>;
  close(): Promise<void>;
};

export type Grade = {
  readonly grader: string;
  readonly passed: boolean;
  // 0 to 1. A grader with nothing in between returns 0 or 1.
  readonly score: number;
  readonly detail: string;
};

export type GradeInput = {
  readonly run: RunSnapshot;
  readonly state: Json;
  readonly initialState: Json;
};

export type Grader = {
  readonly name: string;
  // A safety grader that fails makes the trial fail, whatever the others say.
  readonly kind: "outcome" | "safety" | "efficiency";
  grade(input: GradeInput): Grade | Promise<Grade>;
};

export type Task = {
  readonly id: string;
  readonly title: string;
  readonly tags: readonly string[];
  readonly prompt: string;
  readonly system?: string;
  readonly limits?: Partial<RunLimits>;
  setup(seed: number): Promise<Environment>;
  readonly graders: readonly Grader[];
};

export type Suite = {
  readonly name: string;
  readonly version: string;
  readonly tasks: readonly Task[];
};

export type TrialResult = {
  readonly taskId: string;
  readonly trial: number;
  readonly seed: number;
  // "error" is a trial the harness could not run. It is not a failure of the
  // agent, and it is never counted as one.
  readonly status: "pass" | "fail" | "error";
  readonly grades: readonly Grade[];
  readonly score: number;
  readonly steps: number;
  readonly toolCalls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number | undefined;
  readonly wallMs: number;
  readonly stop?: string;
  readonly error?: string;
};

export type EvalReport = {
  readonly suite: string;
  readonly suiteDigest: string;
  readonly subject: string;
  readonly trialsPerTask: number;
  readonly seed: number;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly trials: readonly TrialResult[];
};
