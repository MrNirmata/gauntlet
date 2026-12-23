import { createHash } from "node:crypto";
import { GauntletError } from "./errors.ts";
import { type JsonOptions, parseStrictJson } from "./strict-json.ts";

export { setOwn } from "./strict-json.ts";

export type Json =
  | null
  | boolean
  | number
  | string
  | readonly Json[]
  | { readonly [key: string]: Json };

export type JsonObject = { readonly [key: string]: Json };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// An object literal or what a JSON parser makes, from any realm. A Date, a
// Map, and an instance of a class are not.
export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

const STRICT: JsonOptions = {
  allowTrailingCommas: false,
  rejectDuplicateKeys: true,
  maxDepth: 128,
  rejectInexactNumbers: true,
};

// JSON.parse keeps the last of two equal keys. A proxy that checks one of
// them and forwards text in which another reader picks the other has checked
// nothing. This parser refuses the text instead, and a number that a double
// would change.
export function parseJson(
  text: string,
  options: Partial<JsonOptions> = {},
): Json {
  const result = parseStrictJson(text, { ...STRICT, ...options });
  if (!result.ok) throw new GauntletError("invalid-argument", result.reason);
  return result.value as Json;
}

// RFC 8785, JSON Canonicalization Scheme. Object keys are ordered by UTF-16
// code unit, numbers are written the way ECMAScript writes them, and there is
// no white space. Two equal values have one text, so a digest of the text
// identifies the value. What is not a JSON value is refused: every Date and
// every Map would have the text {}, and one digest.
export function canonicalJson(value: unknown): string {
  return write(value, 0);
}

const MAX_CANONICAL_DEPTH = 512;

function write(value: unknown, depth: number): string {
  if (depth > MAX_CANONICAL_DEPTH) {
    throw new GauntletError("invalid-argument", "nesting too deep");
  }
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) {
        throw new GauntletError(
          "invalid-argument",
          `${value} has no JSON representation`,
        );
      }
      return JSON.stringify(value);
    case "string":
      if (!value.isWellFormed()) {
        throw new GauntletError(
          "invalid-argument",
          "string holds a lone surrogate",
        );
      }
      return JSON.stringify(value);
    case "object":
      break;
    default:
      throw new GauntletError(
        "invalid-argument",
        `${typeof value} has no JSON representation`,
      );
  }
  if (Array.isArray(value)) {
    // Array.from visits a hole, which map skips, and undefined is refused.
    return `[${Array.from(value, (item) => write(item, depth + 1)).join(",")}]`;
  }
  if (!isPlainObject(value)) {
    throw new GauntletError(
      "invalid-argument",
      "only plain objects have a JSON representation",
    );
  }
  const record = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(record).sort()) {
    const item = record[key];
    // An absent optional field and one set to undefined are the same value.
    if (item === undefined) continue;
    parts.push(`${write(key, depth)}:${write(item, depth + 1)}`);
  }
  return `{${parts.join(",")}}`;
}

export function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

// The identity of a JSON value.
export function digest(value: unknown): string {
  return sha256(canonicalJson(value));
}
