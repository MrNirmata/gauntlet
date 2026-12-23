import { isRecord, type Json, type JsonObject } from "../base/json.ts";
import type { CatalogTool } from "./catalog.ts";

export type ArgumentProblem = {
  readonly stage: "arguments" | "schema";
  readonly reason: string;
};

const MAX_LISTED = 5;
const MAX_NAME_SHOWN = 128;

// What is wrong with the arguments of a call before anyone asks whether it is
// allowed.
export function argumentProblem(
  tool: CatalogTool,
  args: JsonObject,
): ArgumentProblem | undefined {
  const reason = nameProblem(args);
  if (reason) return { stage: "arguments", reason };
  const checked = tool.input?.validate(args) ?? { ok: true };
  if (!checked.ok) {
    const list = checked.errors
      .slice(0, MAX_LISTED)
      .map(({ path, message }) => `${path || "the arguments"}: ${message}`)
      .join("; ");
    return {
      stage: "schema",
      reason: `the arguments do not match the schema. ${list}`,
    };
  }
  const extra = unlisted(tool.definition.inputSchema, args);
  if (extra === undefined) return undefined;
  const name = JSON.stringify(extra.slice(0, MAX_NAME_SHOWN));
  return { stage: "schema", reason: `the schema has no argument ${name}` };
}

// Names that another reader takes for something else. __proto__ is data here,
// and the prototype of something in a careless server. A decoder that does
// not look at the case, as Go's, reads "path" and "PATH" into one field, and
// the policy has seen only one of them.
function nameProblem(value: Json): string | undefined {
  if (Array.isArray(value)) return first(value);
  if (!isRecord(value)) return undefined;
  const names = Object.keys(value);
  if (names.includes("__proto__")) return "an argument is named __proto__";
  const folded = names.map((name) => name.normalize("NFKC").toLowerCase());
  if (new Set(folded).size < names.length) {
    return "two arguments have the same name but for its case";
  }
  return first(Object.values(value));
}

function first(values: readonly Json[]): string | undefined {
  for (const value of values) {
    const problem = nameProblem(value);
    if (problem) return problem;
  }
  return undefined;
}

// Keywords by which a schema can allow a name that is not in properties.
const OPEN_KEYWORDS = [
  "additionalProperties",
  "patternProperties",
  "propertyNames",
  "unevaluatedProperties",
  "dependentSchemas",
  "allOf",
  "anyOf",
  "oneOf",
  "if",
  "$ref",
  "$dynamicRef",
];

// JSON Schema lets every name through that it does not mention. A server that
// reads such an argument reads something no policy was written for, and the
// person who approves a tool cannot see that it exists.
function unlisted(schema: JsonObject, args: JsonObject): string | undefined {
  const { properties } = schema;
  if (!isRecord(properties)) return undefined;
  if (OPEN_KEYWORDS.some((keyword) => Object.hasOwn(schema, keyword))) {
    return undefined;
  }
  return Object.keys(args).find((name) => !Object.hasOwn(properties, name));
}
