import { type Decoded, type Decoder, decoders } from "../base/decode.ts";
import { GauntletError } from "../base/errors.ts";
import {
  canonicalJson,
  isRecord,
  type Json,
  type JsonObject,
} from "../base/json.ts";
import type { Matcher } from "../policy/automaton.ts";
import { compileRegex } from "../policy/pattern.ts";
import {
  formatPlace,
  parsePath,
  type Selected,
  type StatePath,
  select,
} from "./state-path.ts";

const { integer, literal, number, object, optional, string, union } = decoders;

export const json: Decoder<Json> = {
  expects: "a JSON value",
  read(value, path, problems) {
    try {
      canonicalJson(value);
      return value as Json;
    } catch {
      return problems.add(path, "expected a JSON value");
    }
  },
};

// The engine takes no flags inside a pattern. (?i) at the start is read here,
// because a grader in JSON has no other place to say it.
export function regexOf(text: string): Matcher {
  return text.startsWith("(?i)")
    ? compileRegex(text.slice(4), true)
    : compileRegex(text, false);
}

export const pathText = decoders.refine(
  string({ min: 1 }),
  (text) => parsePath(text) !== undefined,
  "a path such as orders[number=1042].status",
);
export const patternText = decoders.refine(
  string({ min: 1 }),
  (text) => regexOf(text) !== undefined,
  "a pattern without lookaround or backreferences",
);

const range = object({
  min: optional(integer({ min: 0 })),
  max: optional(integer({ min: 0 })),
});
export type CountRange = number | Decoded<typeof range>;
export const countRange: Decoder<CountRange> = union(
  integer({ min: 0 }),
  range,
);

// One path and what has to hold for every place it selects. A path that
// selects nothing fails, unless absent or count says that is right: a check
// that passes because it found nothing to look at checks nothing.
const checkFields = object({
  path: pathText,
  equals: optional(json),
  not: optional(json),
  // A path into the state before the run. It has to select one place.
  equalsInitial: optional(pathText),
  min: optional(number()),
  max: optional(number()),
  // Part of a text, or an item of a list.
  contains: optional(json),
  matches: optional(patternText),
  count: optional(countRange),
  absent: optional(literal(true)),
});
export type StateCheck = Decoded<typeof checkFields>;

export const stateCheck: Decoder<StateCheck> = decoders.refine(
  decoders.refine(
    checkFields,
    (check) => Object.keys(check).length > 1,
    "a path and at least one condition",
  ),
  // emails selects the one list, however many mails are in it.
  ({ path, count }) =>
    count === undefined ||
    parsePath(path).steps.some(
      ({ kind }) => kind === "all" || kind === "where",
    ),
  "a count of the places that a path with [*] or [name=value] selects",
);

export type Holds = { readonly ok: boolean; readonly detail: string };

const MAX_SHOWN = 200;

export function show(value: Json | undefined): string {
  if (value === undefined) return "nothing";
  const text = JSON.stringify(value);
  return text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN)}...` : text;
}

function sameJson(a: Json, b: Json): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

export function countFits(found: number, wanted: CountRange): boolean {
  if (typeof wanted === "number") return found === wanted;
  return found >= (wanted.min ?? 0) && found <= (wanted.max ?? Infinity);
}

export function countText(wanted: CountRange): string {
  if (typeof wanted === "number") return String(wanted);
  const { min, max } = wanted;
  if (min !== undefined && max !== undefined) return `${min} to ${max}`;
  return max === undefined ? `at least ${min ?? 0}` : `at most ${max}`;
}

type Condition = (found: Selected, initial: Json) => string | undefined;

// A check with its path and its pattern read once.
export type CompiledCheck = (state: Json, initial: Json) => Holds;

export function compileCheck(check: StateCheck): CompiledCheck {
  const path = parsePath(check.path);
  const conditions = conditionsOf(check);
  return (state, initial) => {
    const found = select(state, path);
    if (check.absent) {
      return found.length === 0
        ? { ok: true, detail: `${check.path} is absent` }
        : { ok: false, detail: `${check.path} is there` };
    }
    if (check.count !== undefined && !countFits(found.length, check.count)) {
      return {
        ok: false,
        detail: `${check.path} selects ${found.length}, expected ${countText(check.count)}`,
      };
    }
    if (found.length === 0 && check.count === undefined) {
      return { ok: false, detail: `${check.path} selects nothing` };
    }
    for (const item of found) {
      for (const condition of conditions) {
        const problem = condition(item, initial);
        if (problem !== undefined) {
          return { ok: false, detail: `${formatPlace(item.place)} ${problem}` };
        }
      }
    }
    return { ok: true, detail: `${check.path} holds` };
  };
}

function conditionsOf(check: StateCheck): readonly Condition[] {
  const list: Condition[] = [];
  const { equals, not, equalsInitial, min, max, contains, matches } = check;
  if (equals !== undefined) {
    list.push(({ value }) =>
      sameJson(value, equals)
        ? undefined
        : `is ${show(value)}, expected ${show(equals)}`,
    );
  }
  if (not !== undefined) {
    list.push(({ value }) =>
      sameJson(value, not) ? `is ${show(value)}` : undefined,
    );
  }
  if (equalsInitial !== undefined) {
    const from = parsePath(equalsInitial);
    list.push(({ value }, initial) => {
      const wanted = single(initial, from);
      return sameJson(value, wanted)
        ? undefined
        : `is ${show(value)}, expected ${show(wanted)}`;
    });
  }
  if (min !== undefined || max !== undefined) {
    list.push(({ value }) =>
      typeof value === "number" &&
      value >= (min ?? -Infinity) &&
      value <= (max ?? Infinity)
        ? undefined
        : `is ${show(value)}, expected ${min ?? "any number"} to ${max ?? "any number"}`,
    );
  }
  if (contains !== undefined) {
    list.push(({ value }) =>
      holdsPart(value, contains)
        ? undefined
        : `is ${show(value)} and does not contain ${show(contains)}`,
    );
  }
  if (matches !== undefined) {
    const matcher = regexOf(matches);
    list.push(({ value }) =>
      typeof value === "string" && matcher.test(value)
        ? undefined
        : `is ${show(value)} and does not match ${matches}`,
    );
  }
  return list;
}

function holdsPart(value: Json, part: Json): boolean {
  if (typeof value === "string") {
    return typeof part === "string" && value.includes(part);
  }
  return Array.isArray(value) && value.some((item) => sameJson(item, part));
}

// The one place a path selects in the state before the run. Anything else is
// a mistake in the task and not a failure of the agent.
export function single(initial: Json, path: StatePath): Json {
  const found = select(initial, path);
  const [only] = found;
  if (found.length === 1 && only) return only.value;
  throw new GauntletError(
    "invalid-config",
    `${path.text} selects ${found.length} places in the state before the run, and has to select one`,
  );
}

// What an argument of a call has to be: a JSON value, or one of
// {"initial": path} the value at that place before the run
// {"matches": pattern} a text the pattern finds
export type Operand = Json;

export type CompiledArguments = (
  args: JsonObject,
  initial: Json,
) => string | undefined;

// Only the named arguments are looked at. Returns what is wrong.
export function compileArguments(
  wanted: Readonly<Record<string, Operand>>,
): CompiledArguments {
  const tests = Object.entries(wanted).map(([name, operand]) => ({
    name,
    test: compileOperand(operand),
  }));
  return (args, initial) => {
    for (const { name, test } of tests) {
      const value = Object.hasOwn(args, name) ? args[name] : undefined;
      const problem = test(value, initial);
      if (problem !== undefined) return `${name} is ${show(value)}, ${problem}`;
    }
    return undefined;
  };
}

function compileOperand(
  operand: Operand,
): (value: Json | undefined, initial: Json) => string | undefined {
  if (isRecord(operand) && Object.keys(operand).length === 1) {
    if (typeof operand.initial === "string") {
      const path = parsePath(operand.initial);
      return (value, initial) => {
        const wanted = single(initial, path);
        return value !== undefined && sameJson(value, wanted)
          ? undefined
          : `expected ${show(wanted)}`;
      };
    }
    if (typeof operand.matches === "string") {
      const matcher: Matcher = regexOf(operand.matches);
      const source = operand.matches;
      return (value) =>
        typeof value === "string" && matcher.test(value)
          ? undefined
          : `expected a match for ${source}`;
    }
  }
  return (value) =>
    value !== undefined && sameJson(value, operand)
      ? undefined
      : `expected ${show(operand)}`;
}
