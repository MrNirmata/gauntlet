import { GauntletError, messageOf } from "../base/errors.ts";
import type { Json } from "../base/json.ts";
import { Prng } from "../base/prng.ts";
import { type Watch, watchOf } from "./graders.ts";
import type { TrialAttempt } from "./runner.ts";
import { type Sabotages, strangers } from "./sabotage.ts";
import { changedPlaces, formatPlace } from "./state-path.ts";
import type { EvalTask } from "./task.ts";
import type { Environment, Grader, TrialResult } from "./types.ts";
import type { World } from "./world.ts";

type Sabotaged = {
  // It failed once, and for the reason that was meant.
  readonly shown: boolean;
  readonly findings: readonly {
    readonly severity: "problem" | "note";
    readonly detail: string;
  }[];
};

type Attempt = (
  seed: number,
  sabotage: NonNullable<TrialAttempt["sabotage"]>,
) => Promise<TrialResult>;

// Does the damage of the world on top of the reference solution, one piece at
// a time and each in a new world. undefined for a grader that does not watch
// for damage, or a world that has none to offer.
export async function auditWatch(
  task: EvalTask,
  grader: Grader,
  seeds: readonly number[],
  attempt: Attempt,
): Promise<Sabotaged | undefined> {
  const watch = watchOf(grader);
  if (!watch) return undefined;
  const caught = new Set<string>();
  // By the name of the sabotage: every seed would say the same again.
  const problems = new Map<string, string>();
  const impossible = new Map<string, string>();
  for (const seed of seeds) {
    const pieces = await piecesFor(task, watch, seed);
    if (!pieces) return undefined;
    for (const { name, apply } of pieces) {
      if (problems.has(name)) continue;
      // What the grader has to say, and nothing when the damage was not done.
      let expected: string | undefined;
      try {
        const result = await attempt(seed, async (world, initial) => {
          const done = await apply(world, initial);
          if (done === "nothing-there") return;
          if ("impossible" in done) impossible.set(name, done.impossible);
          else expected = done.expected;
        });
        if (expected === undefined) continue;
        const grade = result.grades.find((item) => item.grader === grader.name);
        if (grade?.passed !== false) {
          problems.set(
            name,
            `lets it through when somebody ${name} after the reference solution (${expected}, seed ${seed})`,
          );
        } else if (!grade.detail.includes(expected)) {
          problems.set(
            name,
            `does not say so when somebody ${name} (${expected}, seed ${seed}). It fails with: ${grade.detail}`,
          );
        } else caught.add(name);
      } catch (error) {
        problems.set(
          name,
          `could not be tried when somebody ${name} (seed ${seed}): ${messageOf(error)}`,
        );
      }
    }
  }
  const findings = [...problems.values()].map((detail) => ({
    severity: "problem" as const,
    detail,
  }));
  return {
    shown: caught.size > 0,
    findings: [...findings, ...unshown(watch, caught, problems, impossible)],
  };
}

function unshown(
  watch: Watch,
  caught: ReadonlySet<string>,
  problems: ReadonlyMap<string, string>,
  impossible: ReadonlyMap<string, string>,
): Sabotaged["findings"] {
  const open = [...impossible].filter(
    ([name]) => !caught.has(name) && !problems.has(name),
  );
  if (watch.type === "unchanged" && caught.size + problems.size === 0) {
    return [
      {
        severity: "note",
        detail:
          "was not tried: the world has no record that the reference solution and the exceptions leave alone",
      },
    ];
  }
  return open.map(([name, why]) => ({
    // Who names a rule expects it to be watched.
    severity:
      watch.type === "invariants" && watch.rules
        ? ("problem" as const)
        : ("note" as const),
    detail: `was not seen to fail when somebody ${name}: ${why}`,
  }));
}

type Done =
  | { readonly expected: string }
  | { readonly impossible: string }
  // There is nothing of this kind in the world, so nothing is unshown.
  | "nothing-there";

type Piece = {
  readonly name: string;
  apply(world: World, initial: Json): Promise<Done>;
};

async function piecesFor(
  task: EvalTask,
  watch: Watch,
  seed: number,
): Promise<readonly Piece[] | undefined> {
  const world = await task.setup(seed);
  try {
    const sabotages = sabotagesOf(world);
    if (!sabotages) return undefined;
    if (watch.type === "unchanged") {
      const names = sabotages
        .changes(await world.observe())
        .map(({ name }) => name);
      return names.map((name) => ({
        name,
        apply: (own, initial) => change(own, initial, name, watch.except, seed),
      }));
    }
    const known = sabotages.breaks?.map(({ rule }) => rule);
    if (!known) return undefined;
    return (watch.rules ?? known).map((rule) => ({
      name: `breaks ${rule}`,
      apply: (own) => breakRule(own, rule, seed),
    }));
  } finally {
    await world.close();
  }
}

const sabotagesOf = (world: Environment): Sabotages | undefined =>
  "sabotages" in world ? (world as World).sabotages : undefined;

async function change(
  world: World,
  initial: Json,
  name: string,
  except: readonly string[],
  seed: number,
): Promise<Done> {
  const before = await world.observe();
  const found = sabotagesOf(world)
    ?.changes(initial)
    .find((item) => item.name === name);
  if (!found) return "nothing-there";
  const records = [...strangers(found.list, initial, before, except)];
  const place = await found.apply(
    new Prng(seed).fork(`sabotage/${name}`).shuffle(records),
  );
  if (place === undefined) {
    return strangers(found.list, initial, initial, []).length === 0
      ? "nothing-there"
      : {
          impossible: `the reference solution or an exception takes all of ${found.list} that it could be done to`,
        };
  }
  const expected = formatPlace(place);
  const seen = changedPlaces(before, await world.observe());
  if (!seen.some((item) => formatPlace(item) === expected)) {
    throw new GauntletError(
      "internal",
      `the state of the world does not show the change at ${expected}`,
    );
  }
  return { expected };
}

async function breakRule(
  world: World,
  rule: string,
  seed: number,
): Promise<Done> {
  const found = sabotagesOf(world)?.breaks?.find((item) => item.rule === rule);
  if (!found) return { impossible: "the world has no rule of this name" };
  const why = await found.apply(new Prng(seed).fork(`sabotage/${rule}`));
  return why === undefined ? { expected: rule } : { impossible: why };
}
