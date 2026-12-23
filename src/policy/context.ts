import { GauntletError } from "../base/errors.ts";
import { isRecord, type Json, type JsonObject } from "../base/json.ts";
import type { CallContext, ToolEffect } from "./types.ts";
import { EFFECTS_OF_TOOLS } from "./values.ts";

// 2024-01-01 was a Monday. A test that says nothing about the time runs at
// noon on it.
const DEFAULT_NOW = Date.UTC(2024, 0, 1, 12);

const FIELDS = [
  "server",
  "tool",
  "toolEffect",
  "args",
  "principal",
  "session",
  "taint",
  "now",
  "labels",
];

export function readToolEffect(value: unknown): ToolEffect | undefined {
  return EFFECTS_OF_TOOLS.find((item) => item === value);
}

// A recorded or hand-written call. What is left out gets a plain value, except
// the tool. The effect left out is unknown, the way the gateway has it.
export function readCallContext(value: unknown, where: string): CallContext {
  const fail = (what: string): never => {
    throw new GauntletError("invalid-argument", `${where}: ${what}`);
  };
  if (!isRecord(value)) return fail("a call is a JSON object");
  for (const key of Object.keys(value)) {
    if (!FIELDS.includes(key)) fail(`${key} is not a field of a call`);
  }
  const text = (key: string, otherwise?: string): string => {
    const found = Object.hasOwn(value, key) ? value[key] : otherwise;
    return typeof found === "string" ? found : fail(`${key} is a string`);
  };
  const { args = {}, labels = {}, now = DEFAULT_NOW } = value;
  const effect = readToolEffect(value.toolEffect ?? "unknown");
  const taint = value.taint ?? "trusted";
  if (!isRecord(args)) return fail("args is an object");
  if (!isRecord(labels)) return fail("labels is an object");
  const pairs = Object.entries(labels).map(([key, item]) =>
    typeof item === "string"
      ? ([key, item] as const)
      : fail(`the label ${key} is a string`),
  );
  if (typeof now !== "number" || !Number.isFinite(now)) {
    return fail("now is milliseconds since the epoch");
  }
  if (effect === undefined) {
    return fail(`toolEffect is one of ${EFFECTS_OF_TOOLS.join(", ")}`);
  }
  if (taint !== "trusted" && taint !== "untrusted") {
    return fail("taint is trusted or untrusted");
  }
  return {
    server: text("server", "test"),
    tool: text("tool"),
    toolEffect: effect,
    args: args as JsonObject,
    principal: text("principal", "test"),
    session: text("session", "test"),
    taint,
    now,
    labels: Object.fromEntries(pairs),
  };
}

// The fields of a call block in a policy test, under the names a condition
// uses for them.
export const TEST_FIELDS: ReadonlyMap<string, string> = new Map([
  ["server", "server"],
  ["tool", "tool"],
  ["effect", "toolEffect"],
  ["args", "args"],
  ["principal", "principal"],
  ["session", "session"],
  ["tainted", "taint"],
  ["at", "now"],
  ["labels", "labels"],
]);

export function readTestField(name: string, value: Json): Json {
  if (name === "tainted") {
    if (typeof value === "boolean") return value ? "untrusted" : "trusted";
    throw new GauntletError("invalid-argument", "tainted is true or false");
  }
  if (name === "effect" && readToolEffect(value) === undefined) {
    throw new GauntletError(
      "invalid-argument",
      `effect is one of ${EFFECTS_OF_TOOLS.join(", ")}`,
    );
  }
  if (name !== "at") return value;
  const at =
    typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d)?Z$/.test(value)
      ? Date.parse(value)
      : Number.NaN;
  if (Number.isNaN(at)) {
    throw new GauntletError(
      "invalid-argument",
      "at is a time in UTC, such as 2024-01-31T09:30Z",
    );
  }
  return at;
}
