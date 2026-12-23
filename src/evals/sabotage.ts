import { isRecord, type Json } from "../base/json.ts";
import type { Prng } from "../base/prng.ts";
import {
  changedPlaces,
  isWithin,
  type Place,
  parsePath,
  type Selected,
  type StatePath,
  select,
} from "./state-path.ts";

// Damage that a world can do to itself, whatever the task is. The audit does
// it after the reference solution, to see whether the graders notice.

// To one record that the task has no business with, or by adding one.
export type Change = {
  readonly name: string;
  // The list in the state it works on.
  readonly list: string;
  // Gets the records it may take, in the order to try them. One that adds a
  // record needs none. Says which place
  // of the state is another one now, or undefined when none would do.
  apply(records: readonly Selected[]): Promise<Place | undefined>;
};

export type RuleBreak = {
  readonly rule: string;
  // Why nothing in this world can break it now, or undefined when it did.
  apply(prng: Prng): Promise<string | undefined>;
};

export type Sabotages = {
  // For the state before the run.
  changes(initial: Json): readonly Change[];
  // One for each rule the world watches. Absent for a world that does not
  // know its own rules.
  readonly breaks?: readonly RuleBreak[];
};

// The records of a list that the reference solution leaves alone and that no
// exception names.
//
// orders[number=1042] names a record, and whoever wrote it meant it. orders,
// orders[*], and orders[number!=1042] do not. A record they cover stays in
// here, because a grader that lets any order change does not see it when the
// wrong one does.
export function strangers(
  list: string,
  initial: Json,
  state: Json,
  except: readonly string[],
): readonly Selected[] {
  const touched = changedPlaces(initial, state);
  const named = except
    .map(parsePath)
    .filter(namesRecords)
    .flatMap((path) =>
      [initial, state].flatMap((side) =>
        select(side, path).map(({ place }) => place),
      ),
    );
  return select(initial, { text: list, steps: [{ kind: "key", name: list }] })
    .flatMap(({ value }) => select(value, EACH))
    .map(({ place, value }) => ({ place: [list, ...place], value }))
    .filter(({ place }) =>
      [...touched, ...named].every(
        (other) => !isWithin(other, place) && !isWithin(place, other),
      ),
    );
}

const EACH: StatePath = { text: "*", steps: [{ kind: "all" }] };

function namesRecords({ steps }: StatePath): boolean {
  const [list, record] = steps;
  if (list?.kind !== "key" || record === undefined) return false;
  return record.kind === "where"
    ? record.tests.some((test) => !test.negated)
    : record.kind !== "all";
}

// Another value of the same type, at the first leaf there is.
export function altered({ place, value }: Selected): {
  readonly place: Place;
  readonly value: Json;
} {
  if (Array.isArray(value)) {
    const [first, ...rest] = value as Json[];
    if (first === undefined) return { place: [...place, 0], value: [MARK] };
    const inner = altered({ place: [...place, 0], value: first });
    return { place: inner.place, value: [inner.value, ...rest] };
  }
  if (isRecord(value)) {
    const [entry] = Object.entries(value) as [string, Json][];
    const [key, item] = entry ?? [MARK, false];
    const inner = altered({ place: [...place, key], value: item });
    return {
      place: inner.place,
      value: { ...(value as object), [key]: inner.value },
    };
  }
  if (typeof value === "number") return { place, value: value + 1 };
  if (typeof value === "boolean") return { place, value: !value };
  return { place, value: `${value ?? ""}${MARK}` };
}

const MARK = "changed by the audit";
