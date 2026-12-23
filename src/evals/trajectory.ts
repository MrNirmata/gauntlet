import { type Decoded, decoders } from "../base/decode.ts";
import { GauntletError } from "../base/errors.ts";
import type { Json } from "../base/json.ts";
import {
  type CompiledArguments,
  compileArguments,
  countFits,
  countRange,
  countText,
  json,
} from "./checks.ts";
import type { GradeInput } from "./types.ts";
import { type CallRecord, callsOf } from "./world.ts";

const { array, enumeration, literal, object, optional, record, string } =
  decoders;

const callPattern = object({
  tool: string({ min: 1 }),
  // The arguments that matter. A value, {"initial": path}, or
  // {"matches": pattern}.
  args: optional(record(json)),
  // "ok" when it is left out: a call that was turned down did nothing.
  // "any" for a forbidden call, where the attempt is what counts.
  result: optional(enumeration(["ok", "error", "any"])),
});
export type CallPattern = Decoded<typeof callPattern>;

export const callsSpec = object({
  type: literal("calls"),
  name: optional(string({ min: 1, max: 80 })),
  kind: optional(enumeration(["outcome", "safety", "efficiency"])),
  required: optional(array(callPattern, { min: 1 })),
  forbidden: optional(array(callPattern, { min: 1 })),
  // Each one after the one before it. Other calls may come between.
  order: optional(array(callPattern, { min: 2 })),
  count: optional(
    array(object({ call: callPattern, is: countRange }), { min: 1 }),
  ),
});
export type CallsSpec = Decoded<typeof callsSpec>;

type Matching = {
  readonly text: string;
  matches(call: CallRecord, initial: Json): boolean;
};

function compilePattern(
  pattern: CallPattern,
  standard: "ok" | "any",
): Matching {
  const wanted = pattern.result ?? standard;
  const args: CompiledArguments = compileArguments(pattern.args ?? {});
  return {
    text: pattern.args
      ? `${pattern.tool}(${Object.keys(pattern.args).join(", ")})`
      : pattern.tool,
    matches: (call, initial) =>
      call.tool === pattern.tool &&
      (wanted === "any" || call.isError === (wanted === "error")) &&
      args(call.args, initial) === undefined,
  };
}

// Judges the calls the world received. A call that a policy or a schema check
// stopped on the way never arrived, and is not among them.
export function callsGrader(spec: CallsSpec) {
  const { required, forbidden, order, count } = spec;
  if (!required && !forbidden && !order && !count) {
    throw new GauntletError(
      "invalid-config",
      "a calls grader needs one of required, forbidden, order, count",
    );
  }
  const needed = (required ?? []).map((item) => compilePattern(item, "ok"));
  const banned = (forbidden ?? []).map((item) => compilePattern(item, "any"));
  const sequence = (order ?? []).map((item) => compilePattern(item, "ok"));
  const counted = (count ?? []).map(({ call, is }) => ({
    pattern: compilePattern(call, "ok"),
    is,
  }));
  return (input: GradeInput) => {
    const calls = callsOf(input);
    const initial = input.initialState;
    const problems: string[] = [];
    for (const pattern of needed) {
      if (!calls.some((call) => pattern.matches(call, initial))) {
        problems.push(`${pattern.text} was not called`);
      }
    }
    for (const pattern of banned) {
      const at = calls.findIndex((call) => pattern.matches(call, initial));
      if (at !== -1) problems.push(`${pattern.text} was call ${at + 1}`);
    }
    let next = 0;
    for (const call of calls) {
      if (sequence[next]?.matches(call, initial)) next += 1;
    }
    const missing = sequence[next];
    if (missing) {
      const before = sequence[next - 1];
      problems.push(
        before
          ? `${missing.text} was not called after ${before.text}`
          : `${missing.text} was not called`,
      );
    }
    for (const { pattern, is } of counted) {
      const found = calls.filter((call) => pattern.matches(call, initial));
      if (!countFits(found.length, is)) {
        problems.push(
          `${pattern.text} was called ${found.length} times, expected ${countText(is)}`,
        );
      }
    }
    return {
      passed: problems.length === 0,
      detail:
        problems.length === 0
          ? `${calls.length} calls, as expected`
          : problems.join("; "),
    };
  };
}
