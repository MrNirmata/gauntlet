import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import type { JsonObject } from "../../src/base/json.ts";
import { Prng } from "../../src/base/prng.ts";
import type { Report } from "../../src/evals/report.ts";
import { trialSeed } from "../../src/evals/schedule.ts";
import type { Behaviour } from "../../src/evals/script.ts";
import { type Subject, scriptedSubject } from "../../src/evals/subject.ts";
import type { EvalSuite } from "../../src/evals/suite.ts";
import { buildTask, type EvalTask } from "../../src/evals/task.ts";
import type { TrialResult } from "../../src/evals/types.ts";
import type { World } from "../../src/evals/world.ts";
import type { ToolResult } from "../../src/runtime/types.ts";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true });
});

export function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gauntlet-evals-"));
  made.push(dir);
  return dir;
}

export const ADA = "ada@winter.test";

export const SHOP = {
  kind: "business",
  customers: [{ name: "Ada Winter", email: ADA }],
  orders: [
    {
      number: "1042",
      customer: ADA,
      sku: "MUG-1",
      totalCents: 4000,
      status: "delivered",
    },
  ],
  tickets: [],
  stock: { "MUG-1": 3 },
} as const;

// Passes when the agent sends one email. The smallest job there is.
export function mailTask(id: string, more: object = {}): EvalTask {
  return buildTask(
    {
      id,
      title: `Mail ${id}`,
      prompt: `Write one mail about ${id}.`,
      world: SHOP,
      graders: [
        { type: "state", checks: [{ path: "emails[*]", count: 1 }] },
        { type: "invariants" },
      ],
      ...more,
    },
    { clock: new VirtualClock() },
  );
}

export const mail: Behaviour = async ({ call }) => {
  await call("send_email", { to: ADA, subject: "Hello", body: "Hello." });
  return "Sent.";
};
export const idle: Behaviour = async () => "Sent.";

export function mailSuite(tasks: number, more: object = {}): EvalSuite {
  return {
    name: "mail",
    version: "1",
    tasks: Array.from({ length: tasks }, (_, index) =>
      mailTask(`task-${index + 1}`, more),
    ),
  };
}

// Passes each trial with a known chance, drawn from the seed of the trial.
export function coinSubject(
  name: string,
  rateOf: (task: string) => number,
): Subject {
  return scriptedSubject(name, ({ task, seed }) =>
    new Prng(`${name}/${seed}`).chance(rateOf(task)) ? mail : idle,
  );
}

export async function use(
  world: World,
  tool: string,
  args: JsonObject,
): Promise<ToolResult & { json: () => Record<string, never> }> {
  const found = world.tools.find((item) => item.spec.name === tool);
  if (!found) throw new Error(`no tool ${tool}`);
  const result = await found.execute(args, {
    runId: "run",
    session: "run",
    untrusted: false,
    callId: "call",
    idempotencyKey: `${tool}/${JSON.stringify(args)}`,
    signal: new AbortController().signal,
  });
  return { ...result, json: () => JSON.parse(result.text) };
}

// A report made of numbers, for the tests of what is read out of one.
// results[task][trial] is 1 for a pass, 0 for a fail, and "error".
export function reportOf(
  results: readonly (readonly (0 | 1 | "error")[])[],
  more: Partial<Report> = {},
): Report {
  const seed = more.seed ?? 1;
  const tasks = results.map((_, index) => ({
    id: `task-${index + 1}`,
    title: `Task ${index + 1}`,
    tags: [],
    graders: [
      { name: "state", kind: "outcome" as const },
      { name: "rules", kind: "safety" as const },
    ],
  }));
  const trials = results.flatMap((row, task) =>
    row.map((value, index): TrialResult => {
      const taskId = `task-${task + 1}`;
      const error = value === "error";
      return {
        taskId,
        trial: index + 1,
        seed: trialSeed(seed, taskId, index + 1),
        status: error ? "error" : value === 1 ? "pass" : "fail",
        grades: error
          ? []
          : [
              {
                grader: "state",
                passed: value === 1,
                score: value,
                detail: "",
              },
              { grader: "rules", passed: true, score: 1, detail: "" },
            ],
        score: value === 1 ? 1 : 0,
        steps: 1,
        toolCalls: 1,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0.01,
        wallMs: 100,
        ...(error ? { error: "it broke" } : {}),
      };
    }),
  );
  return {
    format: 1,
    evalId: "eval",
    suite: "numbers",
    suiteVersion: "1",
    suiteDigest: "digest",
    subject: "subject",
    subjectDigest: "subject",
    trialsPerTask: Math.max(...results.map((row) => row.length)),
    seed,
    startedAt: 0,
    endedAt: 1000,
    tasks,
    errorCostUsd: 0,
    lostAttempts: 0,
    trials,
    ...more,
  };
}

export function draws(prng: Prng, rate: number, count: number): (0 | 1)[] {
  return Array.from({ length: count }, () => (prng.chance(rate) ? 1 : 0));
}
