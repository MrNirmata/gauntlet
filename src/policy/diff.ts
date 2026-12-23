import { canonicalJson } from "../base/json.ts";
import type {
  CallContext,
  Decision,
  Effect,
  Obligation,
  PolicyEngine,
} from "./types.ts";

export type Change = {
  // Which call, counted from 0.
  readonly index: number;
  readonly call: CallContext;
  readonly before: Decision;
  readonly after: Decision;
  readonly changed: readonly ("effect" | "rule" | "obligations")[];
  // Whether the effect got stricter. "same" when only the rest changed.
  readonly direction: "stricter" | "looser" | "same";
};

export type PolicyDiff = {
  readonly calls: number;
  readonly stricter: number;
  readonly looser: number;
  // Same effect, by another rule or with other obligations.
  readonly other: number;
  readonly changes: readonly Change[];
  // Changes that are counted above and left out of the list.
  readonly omitted: number;
};

const MAX_CHANGES = 1000;

const STRICTNESS: Readonly<Record<Effect, number>> = {
  allow: 0,
  ask: 1,
  deny: 2,
};

// Asks both policies about each recorded call. A change in the wording of a
// reason is not a change in the decision.
export function diffPolicies(
  a: PolicyEngine,
  b: PolicyEngine,
  calls: Iterable<CallContext>,
  maxChanges = MAX_CHANGES,
): PolicyDiff {
  const changes: Change[] = [];
  let index = 0;
  let stricter = 0;
  let looser = 0;
  let other = 0;
  for (const call of calls) {
    const before = a.evaluate(call);
    const after = b.evaluate(call);
    const changed: Change["changed"][number][] = [];
    if (before.effect !== after.effect) changed.push("effect");
    if (before.rule !== after.rule) changed.push("rule");
    if (terms(before.obligations) !== terms(after.obligations)) {
      changed.push("obligations");
    }
    if (changed.length > 0) {
      const step = STRICTNESS[after.effect] - STRICTNESS[before.effect];
      if (step > 0) stricter += 1;
      else if (step < 0) looser += 1;
      else other += 1;
      if (changes.length < maxChanges) {
        changes.push({
          index,
          call,
          before,
          after,
          changed,
          direction: step > 0 ? "stricter" : step < 0 ? "looser" : "same",
        });
      }
    }
    index += 1;
  }
  return {
    calls: index,
    stricter,
    looser,
    other,
    changes,
    omitted: stricter + looser + other - changes.length,
  };
}

// The rule an obligation came from is part of the counter it uses, so a
// renamed rule starts a new count and shows here.
function terms(obligations: readonly Obligation[]): string {
  return canonicalJson(obligations.map(canonicalJson).sort());
}
