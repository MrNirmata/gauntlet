import { printable } from "../text.ts";
import { GauntletError } from "./errors.ts";
import { type Fixed, fixed } from "./fixed.ts";
import { isPlainObject, setOwn } from "./json.ts";

// Turns a parsed file or message into a typed value, and says everything that
// is wrong with it at once. A message names paths, types, and what was
// expected, and never repeats the value: loadConfig puts secrets from the
// environment into the values that come through here.

export type Problem = {
  // risk.limits[2].max. "" is the value itself.
  readonly path: string;
  readonly message: string;
};

const INVALID: unique symbol = Symbol("invalid");

export type Decoder<T> = {
  // Completes "expected ...".
  readonly expects: string;
  read(value: unknown, path: string, problems: Problems): T | typeof INVALID;
};

export type Decoded<D> = D extends Decoder<infer T> ? T : never;

const MAX_PROBLEMS = 100;

class Problems {
  readonly list: Problem[] = [];
  // Paths at which a literal did not match, which tells the forms of a union
  // apart.
  readonly literals = new Set<string>();
  more = 0;

  add(path: string, message: string): typeof INVALID {
    if (this.list.length < MAX_PROBLEMS) this.list.push({ path, message });
    else this.more += 1;
    return INVALID;
  }
}

export type DecodeResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly problems: readonly Problem[];
      // How many there were beyond the first hundred.
      readonly more: number;
    };

export function tryDecode<T>(
  decoder: Decoder<T>,
  value: unknown,
): DecodeResult<T> {
  const problems = new Problems();
  const result = decoder.read(value, "", problems);
  if (result !== INVALID && problems.list.length === 0) {
    return { ok: true, value: result };
  }
  return { ok: false, problems: problems.list, more: problems.more };
}

export function decode<T>(decoder: Decoder<T>, value: unknown): T {
  const result = tryDecode(decoder, value);
  if (result.ok) return result.value;
  throw configError("invalid value", result.problems, result.more);
}

export function configError(
  what: string,
  problems: readonly Problem[],
  more = 0,
): GauntletError {
  const lines = problems
    .slice(0, MAX_PROBLEMS)
    .map(({ path, message }) =>
      path === "" ? message : `${path}: ${message}`,
    );
  const unseen = more + problems.length - lines.length;
  if (unseen > 0) lines.push(`and ${unseen} more`);
  return new GauntletError(
    "invalid-config",
    lines.length === 1
      ? `${what}: ${lines[0]}`
      : [`${what}:`, ...lines.map((line) => `  ${line}`)].join("\n"),
    { details: { problems } },
  );
}

const MAX_NAME = 80;

function quote(name: string): string {
  const text = JSON.stringify(name);
  return printable(
    text.length > MAX_NAME ? `${text.slice(0, MAX_NAME)}…` : text,
  );
}

export function join(path: string, key: string | number): string {
  if (typeof key === "number") return `${path}[${key}]`;
  if (!/^[A-Za-z_][\w-]{0,79}$/.test(key)) return `${path}[${quote(key)}]`;
  return path === "" ? key : `${path}.${key}`;
}

function nameOf(value: unknown): string {
  if (value === undefined) return "nothing";
  if (value === null) return "null";
  if (Array.isArray(value)) return "a list";
  switch (typeof value) {
    case "string":
      return "a string";
    case "number":
      return Number.isFinite(value)
        ? "a number"
        : "a number that is not finite";
    case "boolean":
      return "a boolean";
    default:
      return isPlainObject(value) ? "an object" : "something else";
  }
}

function unexpected(
  expects: string,
  value: unknown,
  path: string,
  problems: Problems,
): typeof INVALID {
  return problems.add(path, `expected ${expects}, got ${nameOf(value)}`);
}

export type Range = { readonly min?: number; readonly max?: number };

function inRange(size: number, { min, max }: Range): boolean {
  return size >= (min ?? -Infinity) && size <= (max ?? Infinity);
}

function rangeText(noun: string, { min, max }: Range, unit = ""): string {
  if (min !== undefined && max !== undefined) {
    return `${noun} from ${min} to ${max}${unit}`;
  }
  if (min !== undefined) return `${noun} of at least ${min}${unit}`;
  if (max !== undefined) return `${noun} of at most ${max}${unit}`;
  return noun;
}

// A decoder for a value of one type, or of one type within limits.
function checked<T>(
  expects: string,
  isType: (value: unknown) => value is T,
  accepts: (value: T) => boolean = () => true,
): Decoder<T> {
  return {
    expects,
    read(value, path, problems) {
      if (!isType(value)) return unexpected(expects, value, path, problems);
      if (accepts(value)) return value;
      return problems.add(path, `expected ${expects}`);
    },
  };
}

const isString = (value: unknown): value is string => typeof value === "string";
const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const isBoolean = (value: unknown): value is boolean =>
  typeof value === "boolean";

// The limits are on the number of characters, in UTF-16 units.
function string(length: Range = {}): Decoder<string> {
  return checked(
    rangeText("a string", length, " characters"),
    isString,
    (value) => inRange(value.length, length),
  );
}

function number(range: Range = {}): Decoder<number> {
  return checked(rangeText("a number", range), isNumber, (value) =>
    inRange(value, range),
  );
}

function integer(range: Range = {}): Decoder<number> {
  return checked(
    rangeText("a whole number", range),
    isNumber,
    (value) => Number.isSafeInteger(value) && inRange(value, range),
  );
}

type Primitive = string | number | boolean | null;

function literal<const T extends Primitive>(wanted: T): Decoder<T> {
  const expects = typeof wanted === "string" ? quote(wanted) : String(wanted);
  return {
    expects,
    read(value, path, problems) {
      if (value === wanted) return wanted;
      problems.literals.add(path);
      return problems.add(path, `expected ${expects}`);
    },
  };
}

function enumeration<const T extends string>(
  options: readonly T[],
): Decoder<T> {
  const expects = `one of ${options.map(quote).join(", ")}`;
  return {
    expects,
    read(value, path, problems) {
      const found = options.find((option) => option === value);
      if (found !== undefined) return found;
      problems.literals.add(path);
      return problems.add(path, `expected ${expects}`);
    },
  };
}

function array<T>(item: Decoder<T>, length: Range = {}): Decoder<readonly T[]> {
  const expects = rangeText("a list", length, " items");
  return {
    expects,
    read(value, path, problems) {
      if (!Array.isArray(value)) {
        return unexpected(expects, value, path, problems);
      }
      if (!inRange(value.length, length)) {
        return problems.add(path, `expected ${expects}, got ${value.length}`);
      }
      const items: T[] = [];
      let valid = true;
      for (const [index, inner] of value.entries()) {
        const read = item.read(inner, join(path, index), problems);
        if (read === INVALID) valid = false;
        else items.push(read);
      }
      return valid ? items : INVALID;
    },
  };
}

// An object used as a map, with names that the file chooses.
function record<T>(item: Decoder<T>): Decoder<Readonly<Record<string, T>>> {
  return {
    expects: "an object",
    read(value, path, problems) {
      if (!isPlainObject(value)) {
        return unexpected("an object", value, path, problems);
      }
      const result: Record<string, T> = {};
      let valid = true;
      for (const key of Object.keys(value)) {
        const read = item.read(value[key], join(path, key), problems);
        if (read === INVALID) valid = false;
        else setOwn(result, key, read);
      }
      return valid ? result : INVALID;
    },
  };
}

export type OptionalField<T> = {
  readonly presence: "optional";
  readonly decoder: Decoder<T>;
};
export type DefaultField<T> = {
  readonly presence: "default";
  readonly decoder: Decoder<T>;
  readonly fallback: T;
};
type Field = Decoder<unknown> | OptionalField<unknown> | DefaultField<unknown>;
type Fields = Readonly<Record<string, Field>>;

type FieldValue<F> = F extends { readonly decoder: Decoder<infer T> }
  ? T
  : Decoded<F>;
type OptionalKeys<F> = {
  [K in keyof F]: F[K] extends OptionalField<unknown> ? K : never;
}[keyof F];

export type ObjectOf<F> = {
  readonly [K in Exclude<keyof F, OptionalKeys<F>>]: FieldValue<F[K]>;
} & { readonly [K in OptionalKeys<F>]?: FieldValue<F[K]> };

function optional<T>(decoder: Decoder<T>): OptionalField<T> {
  return { presence: "optional", decoder };
}

// The fallback is the finished value and is not decoded.
function withDefault<T>(
  decoder: Decoder<T>,
  fallback: NoInfer<T>,
): DefaultField<T> {
  return { presence: "default", decoder, fallback };
}

// Every key has to be known. A misspelled limit that is passed over in
// silence is a limit that is not there.
function object<const F extends Fields>(fields: F): Decoder<ObjectOf<F>> {
  const known = Object.keys(fields);
  const needed = known.filter((key) => !("presence" in (fields[key] as Field)));
  const expects =
    needed.length === 0
      ? "an object"
      : `an object with ${needed.slice(0, 5).join(", ")}`;
  return {
    expects,
    read(value, path, problems) {
      if (!isPlainObject(value)) {
        return unexpected(expects, value, path, problems);
      }
      const result: Record<string, unknown> = {};
      let valid = true;
      const reject = (at: string, message: string): void => {
        problems.add(at, message);
        valid = false;
      };
      const present = (key: string): boolean =>
        Object.hasOwn(value, key) && value[key] !== undefined;
      for (const key of Object.keys(value)) {
        if (Object.hasOwn(fields, key)) continue;
        const near = nearest(
          key,
          known.filter((name) => !present(name)),
        );
        const hint = near === undefined ? "" : `, did you mean ${near}?`;
        reject(join(path, key), `unknown key${hint}`);
      }
      for (const key of known) {
        const field = fields[key] as Field;
        const at = join(path, key);
        const decoder = "presence" in field ? field.decoder : field;
        if (present(key)) {
          const read = decoder.read(value[key], at, problems);
          if (read === INVALID) valid = false;
          else setOwn(result, key, read);
        } else if (!("presence" in field)) {
          reject(at, `is missing, expected ${decoder.expects}`);
        } else if (field.presence === "default") {
          setOwn(result, key, field.fallback);
        }
      }
      return valid ? (result as ObjectOf<F>) : INVALID;
    },
  };
}

// The first form that fits. When none does, and one of them is plainly the
// one that was meant, because the value has its type and its literals, the
// problems are those of that form.
function union<const D extends readonly Decoder<unknown>[]>(
  ...forms: D
): Decoder<Decoded<D[number]>> {
  const expects = forms.map((form) => form.expects).join(" or ");
  return {
    expects,
    read(value, path, problems) {
      const meant: Problems[] = [];
      for (const form of forms) {
        const own = new Problems();
        const read = form.read(value, path, own);
        if (read !== INVALID) return read as Decoded<D[number]>;
        const elsewhere =
          own.list.some((problem) => problem.path === path) ||
          (isPlainObject(value) &&
            Object.keys(value).some((key) =>
              own.literals.has(join(path, key)),
            ));
        if (!elsewhere) meant.push(own);
      }
      const [only] = meant;
      if (!only || meant.length > 1) {
        return unexpected(expects, value, path, problems);
      }
      for (const problem of only.list) {
        problems.add(problem.path, problem.message);
      }
      problems.more += only.more;
      return INVALID;
    },
  };
}

function refine<T>(
  decoder: Decoder<T>,
  accepts: (value: T) => boolean,
  expects: string,
): Decoder<T> {
  return map(
    decoder,
    (value) => {
      if (accepts(value)) return value;
      throw new GauntletError("invalid-config", expects);
    },
    expects,
  );
}

// What convert throws is not shown, since it may quote the value. `expects`
// is.
function map<T, R>(
  decoder: Decoder<T>,
  convert: (value: T) => R,
  expects: string = decoder.expects,
): Decoder<R> {
  return {
    expects,
    read(value, path, problems) {
      const read = decoder.read(value, path, problems);
      if (read === INVALID) return INVALID;
      try {
        return convert(read);
      } catch {
        return problems.add(path, `expected ${expects}`);
      }
    },
  };
}

function text(expects: string): Decoder<string> {
  return checked(expects, isString);
}

// A number and a unit, exact in the smallest unit: 1.5s is 1500, and 0.5ms is
// refused.
function quantity(
  expects: string,
  units: Readonly<Record<string, number>>,
): Decoder<number> {
  return map(
    text(expects),
    (value) => {
      const match = /^(\d{1,15})(?:\.(\d{1,9}))?([A-Za-z]+)$/.exec(value);
      const [, whole = "", fraction = "", unit = ""] = match ?? [];
      const size = Object.hasOwn(units, unit) ? units[unit] : undefined;
      if (size === undefined)
        throw new GauntletError("invalid-config", expects);
      const scale = 10n ** BigInt(fraction.length);
      const scaled = BigInt(whole + fraction) * BigInt(size);
      const result = Number(scaled / scale);
      if (scaled % scale !== 0n || !Number.isSafeInteger(result)) {
        throw new GauntletError("invalid-config", expects);
      }
      return result;
    },
    expects,
  );
}

const HOUR = 3_600_000;

export const decoders = {
  string,
  number,
  integer,
  boolean: checked("true or false", isBoolean) as Decoder<boolean>,
  literal,
  enumeration,
  array,
  record,
  object,
  optional,
  withDefault,
  union,
  map,
  refine,
  // A string is safer in a file: every reader sees the same digits.
  fixed: map(
    {
      expects: 'a decimal such as "0.25"',
      read: (value, path, problems) =>
        isString(value) || isNumber(value)
          ? value
          : unexpected('a decimal such as "0.25"', value, path, problems),
    } satisfies Decoder<string | number>,
    (value): Fixed => fixed(value),
    'a decimal such as "0.25" with at most 8 places',
  ),
  // Milliseconds. A bare number is refused, because nothing says of what.
  duration: quantity('a duration such as "250ms", "5m", or "2h"', {
    ms: 1,
    s: 1000,
    m: 60_000,
    h: HOUR,
    d: 24 * HOUR,
  }),
  // Bytes. KB is 1000 and KiB is 1024.
  byteSize: quantity('a size such as "512B", "64KiB", or "10MB"', {
    B: 1,
    KB: 1e3,
    MB: 1e6,
    GB: 1e9,
    KiB: 2 ** 10,
    MiB: 2 ** 20,
    GiB: 2 ** 30,
  }),
} as const;

const MAX_COMPARED = 64;

// The closest known name, when it is close: one edit, or one in three
// letters. Swapping two neighbours is one edit.
function nearest(name: string, known: readonly string[]): string | undefined {
  if (name.length > MAX_COMPARED) return undefined;
  let best: string | undefined;
  let least = Math.max(1, Math.floor(name.length / 3)) + 1;
  for (const candidate of known) {
    const edits = distance(name.toLowerCase(), candidate.toLowerCase());
    if (edits < least) {
      least = edits;
      best = candidate;
    }
  }
  return best;
}

function distance(a: string, b: string): number {
  let before: number[] = [];
  let last = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const same = a[i - 1] === b[j - 1];
      let edits = Math.min(
        (last[j] as number) + 1,
        (row[j - 1] as number) + 1,
        (last[j - 1] as number) + (same ? 0 : 1),
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        edits = Math.min(edits, (before[j - 2] as number) + 1);
      }
      row.push(edits);
    }
    before = last;
    last = row;
  }
  return last[b.length] as number;
}
