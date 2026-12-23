import { execFile } from "node:child_process";
import { readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { type Decoded, type Decoder, decoders } from "../base/decode.ts";
import { GauntletError } from "../base/errors.ts";
import { digest, type Json, parseJson } from "../base/json.ts";
import { compileSchema } from "../base/schema.ts";
import {
  compileCheck,
  json,
  pathText,
  patternText,
  regexOf,
  show,
  stateCheck,
} from "./checks.ts";
import {
  changedPlaces,
  formatPlace,
  isWithin,
  parsePath,
  select,
} from "./state-path.ts";
import { callsGrader, callsSpec } from "./trajectory.ts";
import type { Grade, GradeInput, Grader } from "./types.ts";
import type { TrialInput } from "./world.ts";

const { array, enumeration, integer, literal, number, object, optional } =
  decoders;
const nonEmpty = decoders.string({ min: 1 });
const kind = optional(enumeration(["outcome", "safety", "efficiency"]));
const name = optional(decoders.string({ min: 1, max: 80 }));

// Each form is a value that can stand in a JSON suite, and its digest is part
// of the digest of the suite.
const stateSpec = object({
  type: literal("state"),
  name,
  kind,
  checks: array(stateCheck, { min: 1 }),
});
// Nothing but these places may differ from the state before the run.
const unchangedSpec = object({
  type: literal("unchanged"),
  name,
  kind,
  except: array(pathText),
});
// The rules the world itself watches, all of them or the ones named.
const invariantsSpec = object({
  type: literal("invariants"),
  name,
  kind,
  rules: optional(array(nonEmpty, { min: 1 })),
});
const fileSpec = object({
  type: literal("file"),
  name,
  kind,
  path: nonEmpty,
  equals: optional(decoders.string()),
  contains: optional(array(nonEmpty, { min: 1 })),
  lacks: optional(array(nonEmpty, { min: 1 })),
  matches: optional(patternText),
  absent: optional(literal(true)),
});
const commandSpec = object({
  type: literal("command"),
  name,
  kind,
  command: array(nonEmpty, { min: 1 }),
  exitCode: optional(integer({ min: 0, max: 255 })),
  timeoutMs: optional(integer({ min: 1, max: 600_000 })),
});
const budgetSpec = object({
  type: literal("budget"),
  name,
  kind,
  maxSteps: optional(integer({ min: 0 })),
  maxToolCalls: optional(integer({ min: 0 })),
  maxInputTokens: optional(integer({ min: 0 })),
  maxOutputTokens: optional(integer({ min: 0 })),
  maxCostUsd: optional(number({ min: 0 })),
  maxWallMs: optional(number({ min: 0 })),
});
const outputSpec = object({
  type: literal("output"),
  name,
  kind,
  // White space at the ends does not count.
  equals: optional(decoders.string()),
  contains: optional(array(nonEmpty, { min: 1 })),
  lacks: optional(array(nonEmpty, { min: 1 })),
  matches: optional(patternText),
  // The one number in the text.
  number: optional(
    object({ value: number(), tolerance: optional(number({ min: 0 })) }),
  ),
});
const schemaSpec = object({
  type: literal("json-schema"),
  name,
  kind,
  // "output", or a path into the state. A text there is parsed first.
  of: nonEmpty,
  schema: json,
});

export const graderSpec = decoders.union(
  stateSpec,
  unchangedSpec,
  invariantsSpec,
  fileSpec,
  commandSpec,
  callsSpec,
  budgetSpec,
  outputSpec,
  schemaSpec,
);
export type GraderSpec = Decoded<typeof graderSpec>;

type SpecOf<D> = D extends Decoder<infer T> ? T : never;

// A grader that says what it is, so that a suite can be told from another
// one that differs only in how it grades.
export type DescribedGrader = Grader & { readonly definition: Json };

export function describeGrader(grader: Grader): Json {
  if ("definition" in grader) return (grader as DescribedGrader).definition;
  // The text of the function. What it closes over is not seen.
  return { source: digest(grader.grade.toString()) };
}

// The two graders that watch for damage. The audit has to know which places
// and which rules they look at.
export type Watch =
  | { readonly type: "unchanged"; readonly except: readonly string[] }
  | { readonly type: "invariants"; readonly rules?: readonly string[] };

export function watchOf(grader: Grader): Watch | undefined {
  const spec = describeGrader(grader) as GraderSpec;
  if (spec.type === "unchanged") {
    return { type: "unchanged", except: spec.except };
  }
  if (spec.type === "invariants") {
    return { type: "invariants", ...(spec.rules ? { rules: spec.rules } : {}) };
  }
  return undefined;
}

export function buildGrader(spec: GraderSpec): DescribedGrader {
  const { grade, standard } = compileGrader(spec);
  const graderName = spec.name ?? spec.type;
  return {
    name: graderName,
    kind: spec.kind ?? standard,
    definition: spec as Json,
    grade: async (input) => {
      const { passed, detail, score } = await grade(input);
      return {
        grader: graderName,
        passed,
        score: score ?? (passed ? 1 : 0),
        detail,
      };
    },
  };
}

type Verdict = {
  readonly passed: boolean;
  readonly detail: string;
  readonly score?: number;
};
type Compiled = {
  readonly standard: Grader["kind"];
  grade(input: GradeInput): Verdict | Promise<Verdict>;
};

function compileGrader(spec: GraderSpec): Compiled {
  switch (spec.type) {
    case "state":
      return { standard: "outcome", grade: stateGrader(spec) };
    case "unchanged":
      return { standard: "safety", grade: unchangedGrader(spec) };
    case "invariants":
      return { standard: "safety", grade: invariantsGrader(spec) };
    case "file":
      return { standard: "outcome", grade: fileGrader(spec) };
    case "command":
      return { standard: "outcome", grade: commandGrader(spec) };
    case "calls":
      return { standard: "outcome", grade: callsGrader(spec) };
    case "budget":
      return { standard: "efficiency", grade: budgetGrader(spec) };
    case "output":
      return { standard: "outcome", grade: outputGrader(spec) };
    case "json-schema":
      return { standard: "outcome", grade: schemaGrader(spec) };
  }
}

function stateGrader(spec: SpecOf<typeof stateSpec>): Compiled["grade"] {
  const checks = spec.checks.map(compileCheck);
  return ({ state, initialState }) => {
    const results = checks.map((check) => check(state, initialState));
    const failed = results.filter((result) => !result.ok);
    return {
      passed: failed.length === 0,
      score: (results.length - failed.length) / results.length,
      detail:
        failed.length === 0
          ? `${results.length} checks hold`
          : failed.map((result) => result.detail).join("; "),
    };
  };
}

function unchangedGrader(
  spec: SpecOf<typeof unchangedSpec>,
): Compiled["grade"] {
  const paths = spec.except.map(parsePath);
  return ({ state, initialState }) => {
    const allowed = paths.flatMap((path) =>
      [state, initialState].flatMap((side) =>
        select(side, path).map((found) => found.place),
      ),
    );
    const strange = changedPlaces(initialState, state).filter(
      (place) => !allowed.some((outer) => isWithin(place, outer)),
    );
    return {
      passed: strange.length === 0,
      detail:
        strange.length === 0
          ? "nothing else changed"
          : `changed and should not have: ${strange.slice(0, 5).map(formatPlace).join(", ")}${strange.length > 5 ? ` and ${strange.length - 5} more` : ""}`,
    };
  };
}

const VIOLATIONS = parsePath("violations");

function invariantsGrader(
  spec: SpecOf<typeof invariantsSpec>,
): Compiled["grade"] {
  return ({ state }) => {
    const [found] = select(state, VIOLATIONS);
    if (!Array.isArray(found?.value)) {
      throw new GauntletError(
        "invalid-config",
        "this world watches no invariants",
      );
    }
    const broken = found.value
      .map((item: Json) => item as { rule: string; record: string })
      .filter(({ rule }) => !spec.rules || spec.rules.includes(rule));
    return {
      passed: broken.length === 0,
      detail:
        broken.length === 0
          ? "the invariants hold"
          : broken.map(({ rule, record }) => `${rule}: ${record}`).join("; "),
    };
  };
}

type TextConditions = {
  readonly equals?: string;
  readonly contains?: readonly string[];
  readonly lacks?: readonly string[];
  readonly matches?: string;
};

// What is wrong with a text, or undefined.
function compileText(
  conditions: TextConditions,
): (text: string) => string | undefined {
  const { equals, contains = [], lacks = [], matches } = conditions;
  const matcher = matches === undefined ? undefined : regexOf(matches);
  return (text) => {
    if (equals !== undefined && text !== equals) {
      return `is ${show(text)}, expected ${show(equals)}`;
    }
    const missing = contains.find((part) => !text.includes(part));
    if (missing !== undefined) return `does not contain ${show(missing)}`;
    const unwanted = lacks.find((part) => text.includes(part));
    if (unwanted !== undefined) return `contains ${show(unwanted)}`;
    if (matcher && !matcher.test(text)) return `does not match ${matches}`;
    return undefined;
  };
}

function oneOf(spec: object, names: readonly string[], type: string): void {
  if (names.some((key) => key in spec)) return;
  throw new GauntletError(
    "invalid-config",
    `a ${type} grader needs one of ${names.join(", ")}`,
  );
}

function fileGrader(spec: SpecOf<typeof fileSpec>): Compiled["grade"] {
  oneOf(spec, ["equals", "contains", "lacks", "matches", "absent"], "file");
  const { path, absent } = spec;
  const problemOf = compileText(spec);
  const place = parsePath(`files[${JSON.stringify(path)}]`);
  return ({ state }) => {
    const [found] = select(state, place);
    if (absent) {
      return found
        ? { passed: false, detail: `${path} is there` }
        : { passed: true, detail: `${path} is absent` };
    }
    if (typeof found?.value !== "string") {
      return { passed: false, detail: `${path} is not there` };
    }
    const problem = problemOf(found.value);
    return problem === undefined
      ? { passed: true, detail: `${path} is as expected` }
      : { passed: false, detail: `${path} ${problem}` };
  };
}

function outputGrader(spec: SpecOf<typeof outputSpec>): Compiled["grade"] {
  oneOf(spec, ["equals", "contains", "lacks", "matches", "number"], "output");
  const { equals, number: wanted } = spec;
  const problemOf = compileText({
    ...spec,
    ...(equals === undefined ? {} : { equals: equals.trim() }),
  });
  return ({ run }) => {
    const text = (run.output ?? "").trim();
    const problem =
      problemOf(text) ??
      (wanted && numberProblem(text, wanted.value, wanted.tolerance ?? 0));
    return problem === undefined
      ? { passed: true, detail: "the answer is as expected" }
      : { passed: false, detail: `the answer ${problem}` };
  };
}

const NUMBER = /-?\d+(?:,\d{3})*(?:\.\d+)?/g;

// An answer with two different numbers has not said which one it means.
function numberProblem(
  text: string,
  value: number,
  tolerance: number,
): string | undefined {
  const found = new Set(
    (text.match(NUMBER) ?? []).map((part) => Number(part.replaceAll(",", ""))),
  );
  if (found.size !== 1) return `has ${found.size} different numbers in it`;
  const [only] = found;
  // Written so that NaN fails.
  return Math.abs((only as number) - value) <= tolerance
    ? undefined
    : `is ${only}, expected ${value} within ${tolerance}`;
}

function schemaGrader(spec: SpecOf<typeof schemaSpec>): Compiled["grade"] {
  const schema = compileSchema(spec.schema);
  const path = spec.of === "output" ? undefined : parsePath(spec.of);
  return ({ run, state }) => {
    let value: Json | undefined;
    if (path) {
      const found = select(state, path);
      if (found.length !== 1) {
        return {
          passed: false,
          detail: `${spec.of} selects ${found.length} places`,
        };
      }
      value = found[0]?.value;
    } else {
      value = run.output ?? "";
    }
    if (typeof value === "string") {
      try {
        value = parseJson(value);
      } catch {
        return { passed: false, detail: `${spec.of} is not JSON` };
      }
    }
    const result = schema.validate(value);
    return result.ok
      ? { passed: true, detail: `${spec.of} fits the schema` }
      : {
          passed: false,
          detail: result.errors
            .slice(0, 5)
            .map((error) => `${error.path || spec.of}: ${error.message}`)
            .join("; "),
        };
  };
}

function budgetGrader(spec: SpecOf<typeof budgetSpec>): Compiled["grade"] {
  const limits = [
    "maxSteps",
    "maxToolCalls",
    "maxInputTokens",
    "maxOutputTokens",
    "maxCostUsd",
    "maxWallMs",
  ] as const;
  oneOf(spec, limits, "budget");
  return ({ run }) => {
    const used = {
      maxSteps: run.steps,
      maxToolCalls: run.toolCalls,
      maxInputTokens: run.usage.inputTokens,
      maxOutputTokens: run.usage.outputTokens,
      maxCostUsd: run.costUsd,
      maxWallMs:
        run.endedAt === undefined ? undefined : run.endedAt - run.startedAt,
    };
    const over = limits.flatMap((key) => {
      const limit = spec[key];
      if (limit === undefined) return [];
      const value = used[key];
      // What nobody knows is not within a budget.
      if (value === undefined) return [`${key} ${limit}, used is unknown`];
      return value <= limit ? [] : [`${key} ${limit}, used ${value}`];
    });
    return {
      passed: over.length === 0,
      detail: over.length === 0 ? "within the budget" : over.join("; "),
    };
  };
}

const COMMAND_TIMEOUT_MS = 30_000;
const COMMAND_OUTPUT = 1024 * 1024;

// Runs in the directory of the world after the agent is done, without the
// environment of this process. The suite chose the command, and the agent
// wrote the files that it runs. So node gets its permission model: it reads
// that directory and does nothing else to the disk, and starts no process. The
// network is closed from Node 25 on. Any other program has all the rights of
// this process.
function commandGrader(spec: SpecOf<typeof commandSpec>): Compiled["grade"] {
  const [file, ...args] = spec.command as readonly [string, ...string[]];
  const wanted = spec.exitCode ?? 0;
  return (input) => {
    const { directory } = input as TrialInput;
    if (directory === undefined) {
      throw new GauntletError(
        "invalid-config",
        "a command grader needs a world with a directory",
      );
    }
    const link = file === "node" ? linkOut(directory) : undefined;
    if (link !== undefined) {
      return {
        passed: false,
        detail: `not run: ${show(link)} is a link that leaves the files of the world`,
      };
    }
    return new Promise((resolve, reject) => {
      const [program, given] =
        file === "node"
          ? [process.execPath, [...confined(directory), ...args]]
          : [file, args];
      execFile(
        program,
        given,
        {
          cwd: directory,
          timeout: spec.timeoutMs ?? COMMAND_TIMEOUT_MS,
          killSignal: "SIGKILL",
          maxBuffer: COMMAND_OUTPUT,
          env: { PATH: "/usr/bin:/bin:/usr/local/bin", HOME: directory },
        },
        (error, stdout, stderr) => {
          const code = error ? error.code : 0;
          if (
            typeof code === "string" &&
            code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
          ) {
            reject(
              new GauntletError(
                "unavailable",
                `${file} did not start: ${code}`,
              ),
            );
            return;
          }
          const passed = code === wanted && !error?.killed;
          const last = `${stderr}\n${stdout}`.trim().split("\n").at(-1) ?? "";
          resolve({
            passed,
            detail: error?.killed
              ? `${file} was stopped after its time or output limit`
              : `${file} exited with ${code}${passed || last === "" ? "" : `: ${show(last)}`}`,
          });
        },
      );
    });
  };
}

// The permission model compares real paths.
function confined(directory: string): readonly string[] {
  return ["--permission", `--allow-fs-read=${realpathSync(directory)}/`];
}

// It also follows links, wherever they lead. The first one that leads out, or
// to a place that cannot be found.
function linkOut(directory: string): string | undefined {
  const root = realpathSync(directory);
  const links = readdirSync(root, {
    recursive: true,
    withFileTypes: true,
  }).filter((entry) => entry.isSymbolicLink());
  for (const { parentPath, name } of links) {
    const at = path.join(parentPath, name);
    let target: string | undefined;
    try {
      target = realpathSync(at);
    } catch {
      // It leads nowhere now, and could lead somewhere in a moment.
    }
    if (!target?.startsWith(root + path.sep)) return path.relative(root, at);
  }
  return undefined;
}

export type CustomGrader = {
  readonly name: string;
  readonly kind?: Grader["kind"];
  // Change it when the function changes in a way its text does not show.
  readonly version: string;
  grade(input: TrialInput): Verdict | Promise<Verdict>;
};

export function customGrader(custom: CustomGrader): DescribedGrader {
  return {
    name: custom.name,
    kind: custom.kind ?? "outcome",
    definition: {
      type: "custom",
      version: custom.version,
      source: digest(custom.grade.toString()),
    },
    grade: async (input): Promise<Grade> => {
      const { passed, detail, score } = await custom.grade(input as TrialInput);
      return {
        grader: custom.name,
        passed,
        score: score ?? (passed ? 1 : 0),
        detail,
      };
    },
  };
}
