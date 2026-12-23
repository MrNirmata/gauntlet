import { readFile } from "node:fs/promises";
import {
  type Decoded,
  type Decoder,
  decoders,
  tryDecode,
} from "../base/decode.ts";
import { GauntletError, messageOf } from "../base/errors.ts";
import { parseJson } from "../base/json.ts";
import type { EvalSuite } from "./suite.ts";
import type { EvalReport, Grade, TrialResult } from "./types.ts";

const {
  array,
  enumeration,
  integer,
  literal,
  number,
  object,
  optional,
  string,
} = decoders;
const count = integer({ min: 0 });
const amount = number({ min: 0 });

const graderKind = enumeration(["outcome", "safety", "efficiency"]);

const grade: Decoder<Grade> = object({
  grader: string({ min: 1 }),
  passed: decoders.boolean,
  score: number({ min: 0, max: 1 }),
  detail: string(),
});

// An unknown cost is null in a file, and undefined here.
const trialFields = object({
  taskId: string({ min: 1 }),
  trial: integer({ min: 1 }),
  seed: count,
  status: enumeration(["pass", "fail", "error"]),
  grades: array(grade),
  score: number({ min: 0, max: 1 }),
  steps: count,
  toolCalls: count,
  inputTokens: count,
  outputTokens: count,
  costUsd: decoders.union(amount, literal(null)),
  wallMs: amount,
  stop: optional(string()),
  error: optional(string()),
});
export const trialResult: Decoder<TrialResult> = decoders.map(
  trialFields,
  ({ costUsd, ...rest }) => ({ ...rest, costUsd: costUsd ?? undefined }),
);

export function storeTrial(result: TrialResult) {
  return { ...result, costUsd: result.costUsd ?? null };
}

export const taskInfo = object({
  id: string({ min: 1 }),
  title: string(),
  tags: array(string()),
  graders: array(object({ name: string({ min: 1 }), kind: graderKind })),
});
export type TaskInfo = Decoded<typeof taskInfo>;

// Stop as soon as the pass rate is known to be above or below this rate.
export const stopRule = object({
  rate: number({ min: 0, max: 1 }),
  level: number({ min: 0.5, max: 0.9999 }),
});
export type StopRule = Decoded<typeof stopRule>;

export const stopped = object({
  reason: enumeration(["cost-cap", "errors", "cancelled"]),
  detail: string(),
});
export type Stopped = Decoded<typeof stopped>;

// The report of the contract and what it takes to judge one: what each
// grader is for, and why trials are missing.
export type Report = EvalReport & {
  readonly format: 1;
  readonly evalId: string;
  readonly suiteVersion: string;
  readonly subjectDigest: string;
  readonly tasks: readonly TaskInfo[];
  readonly stopRule?: StopRule;
  // Why trials were not started. Absent when all were.
  readonly stopped?: Stopped;
  // What attempts cost that ended in an error of the harness. null when one
  // of them has no known cost.
  readonly errorCostUsd: number | null;
  // Attempts that were running when the process was killed. What they cost is
  // not known.
  readonly lostAttempts: number;
};

const report = object({
  format: literal(1),
  evalId: string({ min: 1 }),
  suite: string({ min: 1 }),
  suiteVersion: string({ min: 1 }),
  suiteDigest: string({ min: 1 }),
  subject: string({ min: 1 }),
  subjectDigest: string({ min: 1 }),
  trialsPerTask: integer({ min: 1 }),
  seed: count,
  startedAt: number(),
  endedAt: number(),
  tasks: array(taskInfo, { min: 1 }),
  stopRule: optional(stopRule),
  stopped: optional(stopped),
  errorCostUsd: decoders.union(amount, literal(null)),
  lostAttempts: count,
  trials: array(trialResult),
});

export function taskInfos(suite: EvalSuite): readonly TaskInfo[] {
  return suite.tasks.map(({ id, title, tags, graders }) => ({
    id,
    title,
    tags: [...tags],
    graders: graders.map(({ name, kind }) => ({ name, kind })),
  }));
}

// pass when no outcome and no safety grader failed. An efficiency grader is
// shown and decides nothing.
export function statusOf(
  grades: readonly Grade[],
  graders: TaskInfo["graders"],
): "pass" | "fail" {
  const kinds = new Map(graders.map(({ name, kind }) => [name, kind]));
  return grades.every(
    (item) => item.passed || kinds.get(item.grader) === "efficiency",
  )
    ? "pass"
    : "fail";
}

export function formatReport(value: Report): string {
  return `${JSON.stringify(
    { ...value, trials: value.trials.map(storeTrial) },
    null,
    2,
  )}\n`;
}

const MAX_REPORT_BYTES = 512 * 1024 * 1024;

export async function readReport(file: string): Promise<Report> {
  let bytes: Buffer;
  try {
    bytes = await readFile(file);
  } catch (error) {
    throw new GauntletError(
      "invalid-config",
      `cannot read the report ${file}: ${messageOf(error)}`,
      { cause: error },
    );
  }
  if (bytes.length > MAX_REPORT_BYTES) {
    throw new GauntletError("limit-exceeded", `${file} is too large`);
  }
  return parseReport(bytes.toString("utf8"), file);
}

export function parseReport(text: string, name = "the report"): Report {
  const result = tryDecode(report, parseJson(text));
  if (!result.ok) {
    const [first] = result.problems;
    throw new GauntletError(
      "invalid-config",
      `${name} is not an eval report: ${first?.path}: ${first?.message}`,
    );
  }
  checkReport(result.value, name);
  return result.value;
}

// A report that contradicts itself was edited or cut. A gate that read it as
// it stands could be made to pass by deleting the failures.
function checkReport(value: Report, name: string): void {
  const fail: (why: string) => never = (why) => {
    throw new GauntletError("corrupt", `${name}: ${why}`);
  };
  const tasks = new Map(value.tasks.map((task) => [task.id, task]));
  if (tasks.size !== value.tasks.length) fail("a task is there twice");
  const seen = new Set<string>();
  const most = value.stopRule
    ? value.trialsPerTask * value.tasks.length
    : value.trialsPerTask;
  for (const trial of value.trials) {
    const at = `${trial.taskId} trial ${trial.trial}`;
    const task = tasks.get(trial.taskId);
    if (!task) fail(`${at} is of no task`);
    if (seen.has(at)) fail(`${at} is there twice`);
    seen.add(at);
    if (trial.trial > most) fail(`${at} is past the last trial`);
    if (trial.status === "error") continue;
    const names = trial.grades.map((item) => item.grader);
    if (
      names.length !== task.graders.length ||
      !task.graders.every((grader) => names.includes(grader.name))
    ) {
      fail(`${at} was not graded by all graders of the task`);
    }
    if (statusOf(trial.grades, task.graders) !== trial.status) {
      fail(`${at} is a ${trial.status}, and its grades say otherwise`);
    }
  }
}
