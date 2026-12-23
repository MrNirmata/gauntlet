import { printable } from "../text.ts";
import { GauntletError } from "./errors.ts";
import { isPlainObject } from "./json.ts";

export type SchemaError = {
  // A JSON Pointer into the value. "" is the value itself.
  readonly path: string;
  // Where in the schema the keyword stands, also when a $ref led there.
  readonly schemaPath: string;
  // One line. It names properties, and never repeats a value: a value may be
  // a secret, and the message goes to a log or back to a model.
  readonly message: string;
};

export type SchemaRecord = Readonly<Record<string, unknown>>;

export function schemaError(path: string, message: string): GauntletError {
  return new GauntletError("invalid-argument", `schema ${path}: ${message}`);
}

// One validation may take this many steps. A step is a schema applied to a
// value, a state of a pattern visited, a key looked at, or 16 characters
// compared. Refs that fan out ({"anyOf":[b,b]}, b: {"anyOf":[c,c]}, ...) take
// time exponential in the size of the schema, and this is what stops them.
export const MAX_STEPS = 10_000_000;
// Schemas applied inside one another, through the value and through refs.
export const MAX_APPLY_DEPTH = 1000;

// Ends a validation from any depth. A value nobody finished checking has not
// passed, whatever a `not` around it would make of a failure.
export class Halt extends Error {}

export type Kind =
  | "null"
  | "boolean"
  | "number"
  | "string"
  | "array"
  | "object";

export function kindOf(value: unknown): Kind | undefined {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  switch (typeof value) {
    case "boolean":
    case "string":
      return typeof value as Kind;
    case "number":
      return Number.isFinite(value) ? "number" : undefined;
    default:
      return isPlainObject(value) ? "object" : undefined;
  }
}

// Where a value sits, as a list from the inside out. The text is made only
// for an error.
export type Place =
  | { readonly parent: Place; readonly key: string | number }
  | undefined;

function pointer(place: Place): string {
  const parts: string[] = [];
  for (let at = place; at; at = at.parent) parts.push(escapeToken(at.key));
  return parts
    .reverse()
    .map((part) => `/${part}`)
    .join("");
}

export function escapeToken(key: string | number): string {
  return String(key).replaceAll("~", "~0").replaceAll("/", "~1");
}

const MAX_SHOWN = 60;

export function quote(value: unknown): string {
  const text = JSON.stringify(value);
  return printable(
    text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN)}…` : text,
  );
}

// Collects errors. The outermost one halts when it is full, because by then
// the answer is known. One inside an anyOf only stops collecting.
export class Sink {
  readonly errors: SchemaError[] = [];
  readonly limit: number;
  readonly #outermost: boolean;

  constructor(limit: number, outermost = false) {
    this.limit = limit;
    this.#outermost = outermost;
  }

  get full(): boolean {
    return this.errors.length >= this.limit;
  }

  add(error: SchemaError): void {
    if (this.errors.length < this.limit) this.errors.push(error);
    if (this.#outermost && this.errors.length >= this.limit) throw new Halt();
  }
}

export class Run {
  #left = MAX_STEPS;
  depth = 0;

  readonly spend = (steps: number): void => {
    this.#left -= steps;
    if (this.#left < 0) {
      throw new Halt(`not checked: it takes more than ${MAX_STEPS} steps`);
    }
  };
}

// The properties and items that some keyword has looked at, which is what
// unevaluatedProperties and unevaluatedItems leave alone.
export type Marks = {
  readonly keys: Set<string>;
  readonly items: Set<number>;
};

export type Scene = {
  readonly place: Place;
  readonly run: Run;
  // Absent when only the answer matters, and then the first failure ends it.
  readonly sink: Sink | undefined;
  readonly marks: Marks | undefined;
};

export type Check<T> = (value: T, scene: Scene) => boolean;

export type SchemaNode = {
  readonly path: string;
  // For a value of any kind, then for its own kind.
  readonly any: Check<unknown>[];
  readonly number: Check<number>[];
  readonly string: Check<string>[];
  readonly array: Check<readonly unknown[]>[];
  readonly object: Check<Record<string, unknown>>[];
  // unevaluatedItems and unevaluatedProperties. They read the marks of all
  // the others.
  readonly lastArray: Check<readonly unknown[]>[];
  readonly lastObject: Check<Record<string, unknown>>[];
  // Schemas applied to the same value. A cycle of these would never end.
  readonly inPlace: SchemaNode[];
};

export function fail(scene: Scene, schemaPath: string, message: string): false {
  const { sink, run, place } = scene;
  // A branch of an anyOf goes on after its sink is full. The path is as long
  // as the keys of the value are, so it is paid for, and not made for nobody.
  if (sink && !sink.full) {
    let length = 0;
    for (let at = place; at; at = at.parent) length += String(at.key).length;
    run.spend(length >> 4);
    sink.add({ path: pointer(place), schemaPath, message });
  }
  return false;
}

export function apply(node: SchemaNode, value: unknown, scene: Scene): boolean {
  const { run, sink } = scene;
  run.spend(1);
  const kind = kindOf(value);
  if (kind === undefined) return fail(scene, node.path, "is not a JSON value");
  if (run.depth >= MAX_APPLY_DEPTH) {
    throw new Halt(`not checked: it nests deeper than ${MAX_APPLY_DEPTH}`);
  }
  run.depth += 1;
  const last = node.lastArray.length + node.lastObject.length > 0;
  const marks =
    scene.marks || last
      ? { keys: new Set<string>(), items: new Set<number>() }
      : undefined;
  const inner: Scene = { place: scene.place, run, sink, marks };
  let ok = every(node.any, value, inner);
  if (ok || sink) {
    if (kind === "number") {
      ok = every(node.number, value as number, inner) && ok;
    } else if (kind === "string") {
      ok = every(node.string, value as string, inner) && ok;
    } else if (kind === "array") {
      const items = value as readonly unknown[];
      ok = every(node.array, items, inner) && ok;
      // A failure beside it left marks out, and each would show up again as
      // an item nobody evaluated.
      ok = ok && every(node.lastArray, items, inner);
    } else if (kind === "object") {
      const record = value as Record<string, unknown>;
      ok = every(node.object, record, inner) && ok;
      ok = ok && every(node.lastObject, record, inner);
    }
  }
  run.depth -= 1;
  if (ok && marks && scene.marks) {
    run.spend(marks.keys.size + marks.items.size);
    for (const key of marks.keys) scene.marks.keys.add(key);
    for (const item of marks.items) scene.marks.items.add(item);
  }
  return ok;
}

function every<T>(
  checks: readonly Check<T>[],
  value: T,
  scene: Scene,
): boolean {
  let ok = true;
  for (const check of checks) {
    if (check(value, scene)) continue;
    if (!scene.sink) return false;
    ok = false;
  }
  return ok;
}

// The names of an object's own properties. One set to undefined is not in the
// JSON text of the object, so it is not here either.
export function keysOf(
  record: Readonly<Record<string, unknown>>,
  run: Run,
): string[] {
  const keys = Object.keys(record).filter((key) => record[key] !== undefined);
  run.spend(keys.length);
  return keys;
}

export function has(
  record: Readonly<Record<string, unknown>>,
  key: string,
): boolean {
  return Object.hasOwn(record, key) && record[key] !== undefined;
}

// A text that two values share exactly when they are equal as JSON: 1 and 1.0,
// and objects whatever the order of their keys.
export function fingerprint(value: unknown, run: Run, depth = 0): string {
  if (depth > MAX_APPLY_DEPTH) {
    throw new Halt(`not checked: it nests deeper than ${MAX_APPLY_DEPTH}`);
  }
  run.spend(1);
  switch (kindOf(value)) {
    case undefined:
      throw new Halt("holds something that is not a JSON value");
    case "array":
      return `[${Array.from(value as readonly unknown[], (item) =>
        fingerprint(item, run, depth + 1),
      ).join(",")}]`;
    case "object": {
      const record = value as Record<string, unknown>;
      const parts = keysOf(record, run)
        .sort()
        .map(
          (key) =>
            `${JSON.stringify(key)}:${fingerprint(record[key], run, depth + 1)}`,
        );
      return `{${parts.join(",")}}`;
    }
    case "string":
      run.spend((value as string).length >> 4);
      return JSON.stringify(value);
    default:
      return JSON.stringify(value);
  }
}

export function codePoints(text: string, run: Run): number {
  run.spend(text.length >> 4);
  let count = 0;
  for (let index = 0; index < text.length; index += 1) {
    if ((text.codePointAt(index) as number) > 0xffff) index += 1;
    count += 1;
  }
  return count;
}

// 0.3 is a multiple of 0.1 when both are read as the decimals they are written
// as. As doubles, 0.3 / 0.1 is 2.9999999999999996.
export function isMultiple(value: number, step: number): boolean {
  if (Number.isSafeInteger(value) && Number.isSafeInteger(step)) {
    return value % step === 0;
  }
  const [a, aExponent] = decimal(value);
  const [b, bExponent] = decimal(step);
  const scale = Math.min(aExponent, bExponent);
  const wide = (digits: bigint, exponent: number) =>
    digits * 10n ** BigInt(exponent - scale);
  return wide(a, aExponent) % wide(b, bExponent) === 0n;
}

function decimal(value: number): [bigint, number] {
  const [digits = "0", exponent = "0"] = String(value).split("e");
  const [whole = "0", fraction = ""] = digits.split(".");
  return [BigInt(whole + fraction), Number(exponent) - fraction.length];
}
