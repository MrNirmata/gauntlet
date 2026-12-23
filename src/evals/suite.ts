import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type Clock, systemClock } from "../base/clock.ts";
import { type Decoded, decoders, tryDecode } from "../base/decode.ts";
import { GauntletError, messageOf } from "../base/errors.ts";
import { digest, isRecord, type Json, parseJson } from "../base/json.ts";
import type { ModelClient } from "../models/types.ts";
import {
  customGrader,
  type DescribedGrader,
  describeGrader,
} from "./graders.ts";
import {
  Judge,
  type JudgeOptions,
  judgeGrader,
  parseCalibration,
} from "./judge.ts";
import {
  type Behaviour,
  type ScriptSpec,
  scriptBehaviour,
  scriptSpec,
} from "./script.ts";
import {
  buildTask,
  checkGraderNames,
  type EvalTask,
  TASK_ID,
  type TaskExtras,
  type TaskSpec,
  taskFields,
} from "./task.ts";
import type { Grader, Suite } from "./types.ts";

export type EvalSuite = Omit<Suite, "tasks"> & {
  readonly description?: string;
  readonly tasks: readonly EvalTask[];
};

const MAX_TASKS = 2000;
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

// What a suite module is given. A module that takes it needs no import but
// types, so it works from any directory.
export type SuiteKit = {
  task(
    spec: TaskSpec,
    extras?: Omit<TaskExtras, "clock" | "directory">,
  ): EvalTask;
  readonly grader: typeof customGrader;
  judge(
    options: Omit<JudgeOptions, "client"> & {
      readonly kind: Grader["kind"];
      // The parsed JSON of a calibration record.
      readonly calibration?: unknown;
    },
  ): DescribedGrader;
};

export type ModelSource = (model: string) => ModelClient;

function suiteKit(
  clock: Clock,
  model?: ModelSource,
  directory?: string,
): SuiteKit {
  return {
    task: (spec, extras) => buildTask(spec, { ...extras, clock, directory }),
    grader: customGrader,
    judge: ({ kind, calibration, ...options }) =>
      judgeGrader({
        kind,
        ...(calibration === undefined
          ? {}
          : { calibration: parseCalibration(calibration) }),
        judge: new Judge({
          ...options,
          client: () => {
            if (model) return model(options.model);
            throw new GauntletError(
              "unavailable",
              `judge ${options.name} needs a model, and there is none here`,
            );
          },
        }),
      }),
  };
}

const { array, literal, object, optional, record, string } = decoders;

const jsonSuite = object({
  format: literal(1),
  name: string({ min: 1, max: 64 }),
  version: string({ min: 1, max: 40 }),
  description: optional(string({ max: 2000 })),
  tasks: array(
    object({
      ...taskFields,
      reference: optional(scriptSpec),
      wrong: optional(record(scriptSpec)),
    }),
    { min: 1, max: MAX_TASKS },
  ),
});
export type JsonSuite = Decoded<typeof jsonSuite>;

export function suiteFromJson(
  value: unknown,
  clock: Clock = systemClock,
  directory?: string,
): EvalSuite {
  const result = tryDecode(jsonSuite, value);
  if (!result.ok) {
    const lines = result.problems
      .slice(0, 20)
      .map(
        ({ path: at, message }) => `  ${at === "" ? "suite" : at}: ${message}`,
      );
    const more = result.more + result.problems.length - lines.length;
    if (more > 0) lines.push(`  and ${more} more`);
    throw new GauntletError(
      "invalid-config",
      ["the suite is not valid:", ...lines].join("\n"),
    );
  }
  const { format: _, tasks, ...rest } = result.value;
  return checkSuite({
    ...rest,
    tasks: tasks.map(({ reference, wrong, ...spec }) =>
      buildTask(spec, {
        clock,
        directory,
        ...(reference ? { reference: scriptBehaviour(reference) } : {}),
        ...(wrong ? { wrong: wrongOf(wrong) } : {}),
      }),
    ),
  });
}

function wrongOf(scripts: Readonly<Record<string, ScriptSpec>>) {
  return Object.entries(scripts).map(
    ([name, script]): { name: string; run: Behaviour } => ({
      name,
      run: scriptBehaviour(script),
    }),
  );
}

// For a suite that came out of a module. The types there were erased.
function checkSuite(suite: unknown): EvalSuite {
  const fail = (why: string): never => {
    throw new GauntletError("invalid-config", `the suite ${why}`);
  };
  if (!isRecord(suite)) return fail("is not an object");
  const { name, version, tasks } = suite;
  if (typeof name !== "string" || !NAME.test(name)) {
    return fail("needs a name of small letters, digits, and dashes");
  }
  if (typeof version !== "string" || version === "") {
    return fail("needs a version");
  }
  if (!Array.isArray(tasks) || tasks.length === 0 || tasks.length > MAX_TASKS) {
    return fail(`needs 1 to ${MAX_TASKS} tasks`);
  }
  const seen = new Set<string>();
  for (const task of tasks as unknown[]) {
    if (!isRecord(task) || typeof task.id !== "string") {
      return fail("has a task without an id");
    }
    if (!TASK_ID.test(task.id)) {
      return fail(`has a task with the id ${JSON.stringify(task.id)}`);
    }
    // Written in two cases, two ids would share a file on some disks.
    if (seen.has(task.id)) return fail(`has two tasks ${task.id}`);
    seen.add(task.id);
    if (typeof task.prompt !== "string" || task.prompt.trim() === "") {
      return fail(`has a task ${task.id} without a prompt`);
    }
    if (typeof task.setup !== "function") {
      return fail(`has a task ${task.id} without a setup`);
    }
    if (!Array.isArray(task.graders) || task.graders.length === 0) {
      return fail(`has a task ${task.id} without graders`);
    }
    checkGraderNames(task.id, task.graders as { name: string }[]);
  }
  return suite as EvalSuite;
}

// Seeds whose worlds are part of the digest. A change in the code that makes
// a world shows in the worlds it makes.
const PROBE_SEEDS = [1, 2] as const;
// Raised when a world, a tool, or a grader of this module changes what it
// does. Reports from before are then of another suite.
const WORLD_VERSION = 2;

// Covers the prompts, the limits, the worlds, and the graders. Two reports
// with one digest graded the same work the same way. Scripts are left out:
// they are about the suite and not in it.
export async function suiteDigest(suite: EvalSuite): Promise<string> {
  const tasks: Json[] = [];
  for (const task of suite.tasks) {
    const worlds: Json[] = [];
    for (const seed of PROBE_SEEDS) {
      const world = await task.setup(seed);
      try {
        worlds.push(
          digest({
            state: await world.observe(),
            tools: world.tools.map(({ spec, effect }) => ({ spec, effect })),
          }),
        );
      } finally {
        await world.close();
      }
    }
    tasks.push({
      id: task.id,
      prompt: task.prompt,
      system: task.system ?? null,
      limits: { ...task.limits },
      definition: task.definition ?? null,
      worlds,
      programs: (await task.programs?.()) ?? [],
      graders: task.graders.map((grader) => ({
        name: grader.name,
        kind: grader.kind,
        definition: describeGrader(grader),
      })),
    });
  }
  return digest({
    format: WORLD_VERSION,
    name: suite.name,
    version: suite.version,
    tasks,
  });
}

const MAX_SUITE_BYTES = 16 * 1024 * 1024;
// suites/ next to src/ or dist/.
const SHIPPED = fileURLToPath(new URL("../../suites/", import.meta.url));
const EXTENSIONS = [".json", ".js", ".mjs", ".ts"];

export const SHIPPED_SUITES = ["tool-discipline", "injection"] as const;

export type LoadSuiteOptions = {
  readonly cwd: string;
  readonly clock?: Clock;
  // For a judge in a suite module.
  readonly model?: ModelSource;
};

// A name finds a suite of this package. Anything with a slash or an extension
// is a file. A module is imported, so it runs with the rights of this
// process, like an adapter.
export async function loadSuite(
  reference: string,
  options: LoadSuiteOptions,
): Promise<EvalSuite> {
  const clock = options.clock ?? systemClock;
  const file = NAME.test(reference)
    ? shippedFile(reference)
    : path.resolve(options.cwd, reference);
  if (file.endsWith(".json")) {
    let text: Buffer;
    try {
      text = await readFile(file);
    } catch (error) {
      throw unreadable(file, error);
    }
    if (text.length > MAX_SUITE_BYTES) {
      throw new GauntletError(
        "limit-exceeded",
        `${file} is larger than ${MAX_SUITE_BYTES} bytes`,
      );
    }
    return suiteFromJson(
      parseJson(text.toString("utf8")),
      clock,
      path.dirname(file),
    );
  }
  let module: unknown;
  try {
    module = await import(pathToFileURL(file).href);
  } catch (error) {
    throw unreadable(file, error);
  }
  const exported: unknown = isRecord(module) ? module.default : undefined;
  const suite =
    typeof exported === "function"
      ? await (exported as (kit: SuiteKit) => unknown)(
          suiteKit(clock, options.model, path.dirname(file)),
        )
      : exported;
  return checkSuite(suite);
}

function shippedFile(name: string): string {
  for (const extension of EXTENSIONS) {
    const file = path.join(SHIPPED, `${name}${extension}`);
    if (existsSync(file)) return file;
  }
  throw new GauntletError(
    "not-found",
    `there is no suite ${name}. The ones that come with gauntlet are ${SHIPPED_SUITES.join(" and ")}, and a file needs its path`,
  );
}

function unreadable(file: string, error: unknown): GauntletError {
  return new GauntletError(
    "invalid-config",
    `cannot load the suite ${file}: ${messageOf(error)}`,
    { cause: error },
  );
}
