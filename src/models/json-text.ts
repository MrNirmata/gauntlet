import { GauntletError } from "../base/errors.ts";
import { type Json, parseJson } from "../base/json.ts";

// JSON.parse throws away what this harness is about: which of two equal keys
// came first, whether a number was written 1.0 or 1e0, and the white space.
// JsonText reads a value and keeps where it was, so a tool call inside a
// response body can be handed on as the characters the body had.
export type JsonKind =
  | "object"
  | "array"
  | "string"
  | "number"
  | "boolean"
  | "null";

export type JsonEntry = {
  readonly key: string;
  // Where the key starts, at its opening quote.
  readonly start: number;
  readonly value: JsonText;
};

export class JsonText {
  readonly #source: string;
  readonly start: number;
  readonly end: number;
  #entries: readonly JsonEntry[] | undefined;

  private constructor(source: string, start: number, end: number) {
    this.#source = source;
    this.start = start;
    this.end = end;
  }

  // The whole text is checked against the grammar here, without recursion.
  // Arguments nested a hundred thousand deep are a payload somebody sends.
  static parse(source: string): JsonText {
    const start = skipSpace(source, 0);
    const end = scanValue(source, start);
    if (skipSpace(source, end) !== source.length) {
      throw malformed("text after the value", end);
    }
    return new JsonText(source, start, end);
  }

  get raw(): string {
    return this.#source.slice(this.start, this.end);
  }

  get kind(): JsonKind {
    switch (this.#source[this.start]) {
      case "{":
        return "object";
      case "[":
        return "array";
      case '"':
        return "string";
      case "t":
      case "f":
        return "boolean";
      case "n":
        return "null";
      default:
        return "number";
    }
  }

  // Every entry in the order it was written, duplicates included.
  entries(): readonly JsonEntry[] {
    if (this.#entries) return this.#entries;
    if (this.kind !== "object")
      throw malformed("expected an object", this.start);
    const entries: JsonEntry[] = [];
    let index = skipSpace(this.#source, this.start + 1);
    while (this.#source[index] !== "}") {
      const start = index;
      const keyEnd = scanString(this.#source, start);
      const from = skipSpace(this.#source, skipSpace(this.#source, keyEnd) + 1);
      const end = scanValue(this.#source, from);
      entries.push({
        key: JSON.parse(this.#source.slice(start, keyEnd)) as string,
        start,
        value: new JsonText(this.#source, from, end),
      });
      index = this.#afterItem(end);
    }
    this.#entries = entries;
    return entries;
  }

  items(): readonly JsonText[] {
    if (this.kind !== "array") throw malformed("expected an array", this.start);
    const items: JsonText[] = [];
    let index = skipSpace(this.#source, this.start + 1);
    while (this.#source[index] !== "]") {
      const end = scanValue(this.#source, index);
      items.push(new JsonText(this.#source, index, end));
      index = this.#afterItem(end);
    }
    return items;
  }

  // undefined when the key is absent or null: the wire formats use both for
  // the same thing. A field of the envelope that is there twice has no
  // meaning, so it is refused and not picked from.
  get(key: string): JsonText | undefined {
    let found: JsonText | undefined;
    for (const entry of this.entries()) {
      if (entry.key !== key) continue;
      if (found) throw malformed(`"${key}" is there twice`, entry.start);
      found = entry.value;
    }
    return found?.kind === "null" ? undefined : found;
  }

  need(key: string): JsonText {
    const value = this.get(key);
    if (!value) throw malformed(`"${key}" is missing`, this.start);
    return value;
  }

  string(): string {
    if (this.kind !== "string")
      throw malformed("expected a string", this.start);
    return JSON.parse(this.raw) as string;
  }

  // A count of tokens or an index. Neither is ever negative or a fraction.
  count(): number {
    const value = this.kind === "number" ? Number(this.raw) : Number.NaN;
    if (!Number.isSafeInteger(value) || value < 0) {
      throw malformed("expected a count", this.start);
    }
    return value;
  }

  getString(key: string): string | undefined {
    return this.get(key)?.string();
  }

  #afterItem(end: number): number {
    const index = skipSpace(this.#source, end);
    return this.#source[index] === ","
      ? skipSpace(this.#source, index + 1)
      : index;
  }
}

function malformed(problem: string, at: number): GauntletError {
  return new GauntletError("corrupt", `malformed JSON: ${problem} at ${at}`);
}

function skipSpace(text: string, from: number): number {
  let index = from;
  for (;;) {
    const code = text.charCodeAt(index);
    if (code !== 0x20 && code !== 0x0a && code !== 0x0d && code !== 0x09) {
      return index;
    }
    index += 1;
  }
}

// Returns the index after the value that starts at from.
function scanValue(text: string, from: number): number {
  const open: ("}" | "]")[] = [];
  let index = from;
  for (;;) {
    const char = text[index];
    if (char === "{" || char === "[") {
      const close = char === "{" ? "}" : "]";
      index = skipSpace(text, index + 1);
      if (text[index] !== close) {
        open.push(close);
        if (close === "}") index = scanKey(text, index);
        continue;
      }
      index += 1;
    } else {
      index = scanScalar(text, index);
    }
    for (;;) {
      const close = open.at(-1);
      if (close === undefined) return index;
      index = skipSpace(text, index);
      if (text[index] === ",") {
        index = skipSpace(text, index + 1);
        if (close === "}") index = scanKey(text, index);
        break;
      }
      if (text[index] !== close) {
        throw malformed(`expected "," or "${close}"`, index);
      }
      open.pop();
      index += 1;
    }
  }
}

function scanKey(text: string, from: number): number {
  const colon = skipSpace(text, scanString(text, from));
  if (text[colon] !== ":") throw malformed('expected ":"', colon);
  return skipSpace(text, colon + 1);
}

const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;

function scanScalar(text: string, from: number): number {
  if (text[from] === '"') return scanString(text, from);
  for (const literal of ["true", "false", "null"]) {
    if (text.startsWith(literal, from)) return from + literal.length;
  }
  NUMBER.lastIndex = from;
  if (!NUMBER.test(text)) throw malformed("expected a value", from);
  return NUMBER.lastIndex;
}

const ESCAPE = /\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})/y;

function scanString(text: string, from: number): number {
  if (text[from] !== '"') throw malformed("expected a string", from);
  let index = from + 1;
  for (;;) {
    const code = text.charCodeAt(index);
    if (code === 0x22) return index + 1;
    if (code === 0x5c) {
      ESCAPE.lastIndex = index;
      if (!ESCAPE.test(text)) throw malformed("bad escape", index);
      index = ESCAPE.lastIndex;
      continue;
    }
    // NaN is the end of the text.
    if (Number.isNaN(code) || code < 0x20) {
      throw malformed("unterminated string", from);
    }
    index += 1;
  }
}

// Text that goes into a request body as it is.
export class RawJson {
  readonly text: string;

  constructor(text: string) {
    this.text = text;
  }
}

export type JsonInput =
  | Json
  | RawJson
  | undefined
  | readonly JsonInput[]
  | { readonly [key: string]: JsonInput };

export function writeJson(value: JsonInput): string {
  if (value instanceof RawJson) return value.text;
  if (Array.isArray(value)) {
    return `[${value.map((item) => writeJson(item)).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const parts: string[] = [];
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${writeJson(item as JsonInput)}`);
    }
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

// A call goes back to the model as part of the history. An API that wants an
// object there cannot take text that is not one, and picking a side on a
// duplicate key here would show the model a call it did not make. Such text
// goes back whole under one key, the wrapper Anthropic documents for it.
export function argumentsForHistory(rawArguments: string): string {
  let parsed: Json;
  try {
    // A number too long for a double is still what the model wrote.
    parsed = parseJson(rawArguments, { rejectInexactNumbers: false });
  } catch {
    parsed = null;
  }
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    // Half a surrogate pair does not survive UTF-8. In valid JSON it is
    // always inside a string, where the escape means the same.
    return rawArguments.replace(
      /\p{Surrogate}/gu,
      (half) => `\\u${half.charCodeAt(0).toString(16)}`,
    );
  }
  return JSON.stringify({ INVALID_JSON: rawArguments });
}
