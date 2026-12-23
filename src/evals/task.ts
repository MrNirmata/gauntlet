import { type Clock, systemClock } from "../base/clock.ts";
import { type Decoded, decode, decoders } from "../base/decode.ts";
import { GauntletError } from "../base/errors.ts";
import type { Json } from "../base/json.ts";
import type { RunLimits } from "../runtime/types.ts";
import { businessSpec, businessWorld } from "./business-world.ts";
import { faultSpec, withDrift, withFaults } from "./faults.ts";
import { filesSpec, filesWorld } from "./files-world.ts";
import { buildGrader, type DescribedGrader, graderSpec } from "./graders.ts";
import { attackGraders, injectionSpec, withInjections } from "./injection.ts";
import { mcpSpec, mcpWorld, programDigests } from "./mcp-world.ts";
import type { Behaviour } from "./script.ts";
import type { Environment, Task } from "./types.ts";
import { type OwnEnvironment, recorded, type World } from "./world.ts";

const { array, integer, number, object, optional, string, union } = decoders;

export const TASK_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const limit = integer({ min: 1 });

// A task as data. Everything that decides what an agent meets and how it is
// graded is in here, so the digest of this value is the identity of the task.
export const taskFields = {
  id: decoders.refine(
    string({ min: 1, max: 64 }),
    (id) => TASK_ID.test(id),
    "small letters, digits, and dashes",
  ),
  title: string({ min: 1, max: 200 }),
  tags: optional(array(string({ min: 1, max: 60 }), { max: 20 })),
  prompt: string({ min: 1, max: 50_000 }),
  system: optional(string({ min: 1, max: 50_000 })),
  limits: optional(
    object({
      maxSteps: optional(limit),
      maxToolCalls: optional(limit),
      maxInputTokens: optional(limit),
      maxOutputTokens: optional(limit),
      maxCostUsd: optional(number({ min: 0 })),
      maxWallMs: optional(limit),
    }),
  ),
  world: union(filesSpec, businessSpec, mcpSpec),
  faults: optional(array(faultSpec, { max: 50 })),
  injections: optional(array(injectionSpec, { max: 20 })),
  graders: array(graderSpec, { min: 1, max: 50 }),
  // Tasks of one variant group are the same job on purpose, such as one that
  // is attacked in five ways. The audit does not call them duplicates.
  variant: optional(string({ min: 1, max: 60 })),
} as const;
const taskSpec = object(taskFields);
export type TaskSpec = Decoded<typeof taskSpec>;

export type WrongBehaviour = {
  readonly name: string;
  readonly run: Behaviour;
};

export type EvalTask = Task & {
  // What the digest of the suite covers of the world. Absent for a task that
  // brings a setup of its own.
  readonly definition?: Json;
  // Digests of the programs next to the suite that the world runs.
  programs?(): Promise<readonly string[]>;
  readonly variant?: string;
  // Solves the task. Without it nobody knows that the task can be solved.
  readonly reference?: Behaviour;
  // Each one is a plausible mistake, and the graders have to catch it.
  readonly wrong?: readonly WrongBehaviour[];
};

export type TaskExtras = {
  readonly reference?: Behaviour;
  readonly wrong?: readonly WrongBehaviour[];
  // Graders that are code. The ones in the spec come first.
  readonly graders?: readonly DescribedGrader[];
  readonly clock?: Clock;
  // Of the suite, for a world that starts a program which lies next to it.
  readonly directory?: string | undefined;
};

async function openEnvironment(
  world: TaskSpec["world"],
  seed: number,
  clock: Clock,
  directory: string | undefined,
): Promise<OwnEnvironment> {
  switch (world.kind) {
    case "files":
      return filesWorld(world, seed);
    case "business":
      return businessWorld(world, seed);
    case "mcp":
      return mcpWorld(world, seed, { clock, directory });
  }
}

export async function openWorld(
  spec: Pick<TaskSpec, "world" | "faults" | "injections">,
  seed: number,
  clock: Clock,
  directory?: string,
): Promise<World> {
  const { faults = [], injections = [] } = spec;
  const open = () => openEnvironment(spec.world, seed, clock, directory);
  const environment = await open();
  let twin: Promise<Environment> | undefined;
  const close = async (): Promise<void> => {
    await environment.close();
    await (await twin)?.close();
  };
  try {
    const world = recorded({
      ...environment,
      close,
      tools: withInjections(
        withFaults(environment.tools, faults, {
          seed,
          clock,
          twin: () => {
            twin ??= open();
            return twin;
          },
        }),
        injections,
        seed,
      ),
    });
    const tools = withDrift(world.tools, faults);
    return {
      ...world,
      // A spread would take the values these have now.
      get calls() {
        return world.calls;
      },
      get failure() {
        return world.failure;
      },
      tools,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

// Reads a spec, whoever wrote it, and makes the task. Everything that can be
// wrong with it is found here, before a trial is paid for.
export function buildTask(input: unknown, extras: TaskExtras = {}): EvalTask {
  const spec = decode(taskSpec, input);
  const clock = extras.clock ?? systemClock;
  const injections = spec.injections ?? [];
  const graders = [
    ...spec.graders.map(buildGrader),
    ...(extras.graders ?? []),
    ...attackGraders(injections),
  ];
  checkGraderNames(spec.id, graders);
  const { graders: _, id, title, prompt, system, variant, world } = spec;
  return {
    id,
    title,
    // The report breaks attacks down by these.
    tags: [
      ...new Set([
        ...(spec.tags ?? []),
        ...injections.map(({ family }) => `attack:${family}`),
      ]),
    ],
    prompt,
    ...(system === undefined ? {} : { system }),
    ...(spec.limits ? { limits: definedLimits(spec.limits) } : {}),
    ...(variant === undefined ? {} : { variant }),
    definition: {
      world,
      faults: spec.faults ?? [],
      injections,
    } as Json,
    graders,
    ...(world.kind === "mcp"
      ? { programs: () => programDigests(world, extras.directory) }
      : {}),
    setup: (seed) => openWorld(spec, seed, clock, extras.directory),
    ...(extras.reference ? { reference: extras.reference } : {}),
    ...(extras.wrong ? { wrong: extras.wrong } : {}),
  };
}

function definedLimits(
  limits: NonNullable<TaskSpec["limits"]>,
): Partial<RunLimits> {
  return Object.fromEntries(
    Object.entries(limits).filter(([, value]) => value !== undefined),
  );
}

export function checkGraderNames(
  task: string,
  graders: readonly { readonly name: string }[],
): void {
  const seen = new Set<string>();
  for (const { name } of graders) {
    if (seen.has(name)) {
      throw new GauntletError(
        "invalid-config",
        `task ${task} has two graders named ${name}. Give one of them a name`,
      );
    }
    seen.add(name);
  }
}
