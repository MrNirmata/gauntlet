import { GauntletError } from "../base/errors.ts";
import { isRecord, type Json } from "../base/json.ts";

// A small language for places in a JSON value.
//
//   orders[number=1042].status    the status of the order with that number
//   refunds[*].amountCents        of every refund
//   refunds[-1].id                of the last one
//   files["src/app.ts"]           a key that is not a plain word
//   tickets[status=open,ref!=T-1] both have to hold
//   files.*                       every value of an object
//   $                             the value itself
//
// A path selects any number of places, and none is an answer too. In a
// filter the values are compared as text, so 1042 finds the number and the
// string.

type Test = {
  readonly key: string;
  readonly wanted: string;
  readonly negated: boolean;
};
type Step =
  | { readonly kind: "key"; readonly name: string }
  | { readonly kind: "index"; readonly index: number }
  | { readonly kind: "all" }
  | { readonly kind: "where"; readonly tests: readonly Test[] };

export type StatePath = {
  readonly text: string;
  readonly steps: readonly Step[];
};

export type Place = readonly (string | number)[];
export type Selected = { readonly place: Place; readonly value: Json };

const MAX_PATH_CHARS = 1000;
const WORD = /^[A-Za-z_$][\w$-]*/;

export function parsePath(text: string): StatePath {
  const fail: (at: number, why: string) => never = (at, why) => {
    throw new GauntletError(
      "invalid-config",
      `path ${JSON.stringify(text.slice(0, 100))}: ${why}, at character ${at + 1}`,
    );
  };
  if (text.length > MAX_PATH_CHARS) {
    fail(MAX_PATH_CHARS, `it has more than ${MAX_PATH_CHARS} characters`);
  }
  if (text === "$") return { text, steps: [] };
  const steps: Step[] = [];
  let at = 0;
  const readKey = (): void => {
    if (text[at] === "*") {
      steps.push({ kind: "all" });
      at += 1;
      return;
    }
    const [name] = WORD.exec(text.slice(at)) ?? [];
    if (name === undefined) fail(at, "a name was expected");
    steps.push({ kind: "key", name });
    at += name.length;
  };
  if (text[at] !== "[") readKey();
  while (at < text.length) {
    if (text[at] === ".") {
      at += 1;
      readKey();
    } else if (text[at] === "[") {
      const { step, end } = readBracket(text, at, fail);
      steps.push(step);
      at = end;
    } else {
      fail(at, 'a "." or a "[" was expected');
    }
  }
  if (steps.length === 0) fail(0, "it is empty");
  return { text, steps };
}

function readBracket(
  text: string,
  start: number,
  fail: (at: number, why: string) => never,
): { readonly step: Step; readonly end: number } {
  if (text[start + 1] === '"') {
    const quoted = /^"(?:[^"\\]|\\.)*"/.exec(text.slice(start + 1))?.[0];
    const end = start + 1 + (quoted?.length ?? 0);
    if (quoted === undefined || text[end] !== "]") {
      return fail(start, "the quoted key is not closed");
    }
    try {
      const name: unknown = JSON.parse(quoted);
      return { step: { kind: "key", name: String(name) }, end: end + 1 };
    } catch {
      return fail(start, "the quoted key is not a JSON string");
    }
  }
  const close = text.indexOf("]", start);
  if (close === -1) return fail(start, "the [ is not closed");
  const inside = text.slice(start + 1, close);
  const end = close + 1;
  if (inside === "*") return { step: { kind: "all" }, end };
  if (/^-?\d{1,9}$/.test(inside)) {
    return { step: { kind: "index", index: Number(inside) }, end };
  }
  const tests = inside.split(",").map((part): Test => {
    const match = /^\s*([A-Za-z_$][\w$-]*)\s*(!?=)\s*(.*?)\s*$/.exec(part);
    const [, key, operator, wanted] = match ?? [];
    if (key === undefined || wanted === undefined || wanted === "") {
      return fail(start, "in [ ] goes *, a number, or name=value");
    }
    return { key, wanted, negated: operator === "!=" };
  });
  return { step: { kind: "where", tests }, end };
}

export function select(state: Json, path: StatePath): readonly Selected[] {
  let places: readonly Selected[] = [{ place: [], value: state }];
  for (const step of path.steps) {
    places = places.flatMap((from) => follow(from, step));
  }
  return places;
}

function follow({ place, value }: Selected, step: Step): readonly Selected[] {
  const inner = (key: string | number, item: Json): Selected => ({
    place: [...place, key],
    value: item,
  });
  switch (step.kind) {
    case "key":
      // An inherited name such as constructor is not in the state.
      return isRecord(value) && Object.hasOwn(value, step.name)
        ? [inner(step.name, value[step.name] as Json)]
        : [];
    case "index": {
      if (!Array.isArray(value)) return [];
      const index = step.index < 0 ? value.length + step.index : step.index;
      return index >= 0 && index < value.length
        ? [inner(index, value[index] as Json)]
        : [];
    }
    case "all":
      return entriesOf(value).map(([key, item]) => inner(key, item));
    case "where":
      return entriesOf(value).flatMap(([key, item]) =>
        step.tests.every((test) => holds(item, test)) ? [inner(key, item)] : [],
      );
  }
}

function entriesOf(value: Json): readonly (readonly [string | number, Json])[] {
  if (Array.isArray(value)) {
    return value.map((item: Json, index) => [index, item] as const);
  }
  return isRecord(value) ? (Object.entries(value) as [string, Json][]) : [];
}

function holds(item: Json, { key, wanted, negated }: Test): boolean {
  if (!isRecord(item)) return false;
  const found = Object.hasOwn(item, key) ? item[key] : undefined;
  const same = typeof found !== "object" && String(found) === wanted;
  return same !== negated;
}

// Every place at which the two states differ, as deep as they can be told
// apart. A record that is there on one side only is one place.
export function changedPlaces(before: Json, after: Json): readonly Place[] {
  const changed: Place[] = [];
  const visit = (a: Json | undefined, b: Json | undefined, at: Place): void => {
    const lists = Array.isArray(a) && Array.isArray(b);
    if (lists || (isRecord(a) && isRecord(b))) {
      const left = new Map(entriesOf(a as Json));
      const right = new Map(entriesOf(b as Json));
      for (const key of new Set([...left.keys(), ...right.keys()])) {
        visit(left.get(key), right.get(key), [...at, key]);
      }
      return;
    }
    if (a !== b) changed.push(at);
  };
  visit(before, after, []);
  return changed;
}

export function isWithin(place: Place, outer: Place): boolean {
  return (
    outer.length <= place.length &&
    outer.every((key, index) => key === place[index])
  );
}

export function formatPlace(place: Place): string {
  if (place.length === 0) return "$";
  return place
    .map((key, index) => {
      if (typeof key === "number") return `[${key}]`;
      if (WORD.exec(key)?.[0] !== key) return `[${JSON.stringify(key)}]`;
      return index === 0 ? key : `.${key}`;
    })
    .join("");
}
