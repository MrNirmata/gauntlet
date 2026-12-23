import type { Json } from "../base/json.ts";

// The third truth value, with the reason a person needs to mend the rule.
// Only "missing" can be answered by ??.
export class Undecided {
  readonly kind: "missing" | "type" | "value";
  readonly message: string;

  constructor(kind: "missing" | "type" | "value", message: string) {
    this.kind = kind;
    this.message = message;
  }
}

export type Value = Json | Undecided;

export type Type =
  // oneOf: every value the string can have, when they are known.
  | { readonly kind: "string"; readonly oneOf?: readonly string[] }
  | { readonly kind: "number" | "bool" | "null" }
  // Units live in the checker only. At run time these are plain numbers, and
  // a program that would mix them does not compile.
  | { readonly kind: "duration" | "size" | "time" }
  | { readonly kind: "list" | "map"; readonly item: Type }
  // JSON whose type is known when the call comes.
  | { readonly kind: "any" }
  // Already reported. Agrees with everything.
  | { readonly kind: "broken" };

export const STRING: Type = { kind: "string" };
export const NUMBER: Type = { kind: "number" };
export const BOOL: Type = { kind: "bool" };
export const ANY: Type = { kind: "any" };
export const BROKEN: Type = { kind: "broken" };

export function typeName(type: Type): string {
  switch (type.kind) {
    case "string":
    case "number":
    case "duration":
    case "size":
    case "map":
      return `a ${type.kind}`;
    case "bool":
      return "true or false";
    case "time":
      return "a time of day";
    case "null":
      return "null";
    case "any":
    case "broken":
      return "a value";
    case "list":
      return type.item.kind === "any" || type.item.kind === "broken"
        ? "a list"
        : `a list of ${type.item.kind}s`;
  }
}

export type JsonKind = "string" | "number" | "bool" | "null" | "list" | "map";

export const JSON_KINDS: readonly JsonKind[] = [
  "string",
  "number",
  "bool",
  "null",
  "list",
  "map",
];

export function kindOf(value: Json): JsonKind {
  if (value === null) return "null";
  if (Array.isArray(value)) return "list";
  switch (typeof value) {
    case "string":
      return "string";
    case "number":
      return "number";
    case "boolean":
      return "bool";
    default:
      return "map";
  }
}

export function kindName(kind: JsonKind): string {
  if (kind === "bool") return "true or false";
  return kind === "null" ? "null" : `a ${kind}`;
}

export const EFFECTS_OF_TOOLS = [
  "read",
  "write",
  "destructive",
  "spend",
  "unknown",
] as const;

export const WEEKDAYS = [
  "sun",
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
] as const;

// What a condition can name without defining it.
export const VARIABLES: ReadonlyMap<string, Type> = new Map<string, Type>([
  ["server", STRING],
  ["tool", STRING],
  ["effect", { kind: "string", oneOf: EFFECTS_OF_TOOLS }],
  ["principal", STRING],
  ["session", STRING],
  ["tainted", BOOL],
  ["args", { kind: "map", item: ANY }],
  ["labels", { kind: "map", item: STRING }],
  ["time", { kind: "time" }],
  ["weekday", { kind: "string", oneOf: WEEKDAYS }],
]);
