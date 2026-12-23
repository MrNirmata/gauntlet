import type { CheckedTest } from "./check.ts";
import type { Compiled, CompiledRule } from "./compile.ts";
import { judge, type Policy } from "./engine.ts";
import { positionAt } from "./source.ts";
import type { Decision, Effect, SourcePosition } from "./types.ts";

export type TestResult = {
  readonly name: string;
  readonly file: string;
  readonly position: SourcePosition;
  readonly ok: boolean;
  readonly expected: { readonly effect: Effect; readonly by?: string };
  readonly decision: Decision;
};

export type RuleCoverage = {
  readonly rule: string;
  // Tests in which the condition held, and tests the rule decided.
  readonly matched: number;
  readonly decided: number;
};

// A change to one rule, or to the default, that every test still passes.
export type Mutant = {
  // A rule name, or "default".
  readonly rule: string;
  readonly change: string;
};

export type TestReport = {
  readonly results: readonly TestResult[];
  readonly failed: number;
  readonly coverage: readonly RuleCoverage[];
  // Rules that no test makes match.
  readonly uncovered: readonly string[];
  // Absent when a test fails: a mutant is judged by tests that pass.
  readonly mutation?: {
    readonly total: number;
    readonly survivors: readonly Mutant[];
  };
};

function passes(test: CheckedTest, decision: Decision): boolean {
  const { effect, by } = test.item.expect;
  if (decision.effect !== effect) return false;
  return by === undefined || by.name === (decision.rule ?? "default");
}

export function runTests(
  policy: Policy,
  tests: readonly CheckedTest[] = policy.compiled.program.tests,
): TestReport {
  const { compiled } = policy;
  const matched = new Map<string, number>();
  const decided = new Map<string, number>();
  const count = (map: Map<string, number>, name: string): void => {
    map.set(name, (map.get(name) ?? 0) + 1);
  };
  const results = tests.map((test): TestResult => {
    const decision = policy.evaluate(test.call);
    for (const name of decision.matched) count(matched, name);
    if (decision.rule !== undefined) count(decided, decision.rule);
    const { effect, by } = test.item.expect;
    return {
      name: test.item.name,
      file: test.file.id,
      position: positionAt(test.file.text, test.item.span.start),
      ok: passes(test, decision),
      expected: by === undefined ? { effect } : { effect, by: by.name },
      decision,
    };
  });
  const coverage = compiled.rules.map((rule) => ({
    rule: rule.name,
    matched: matched.get(rule.name) ?? 0,
    decided: decided.get(rule.name) ?? 0,
  }));
  const failed = results.filter((result) => !result.ok).length;
  return {
    results,
    failed,
    coverage,
    uncovered: coverage
      .filter((item) => item.matched === 0)
      .map((item) => item.rule),
    ...(failed > 0 ? {} : { mutation: mutate(compiled, tests) }),
  };
}

// What each effect becomes when it is flipped. A test suite that does not
// notice an ask or a deny turning into an allow does not guard the rule.
const FLIPPED: Readonly<Record<Effect, Effect>> = {
  allow: "deny",
  deny: "allow",
  ask: "allow",
};

function mutate(
  compiled: Compiled,
  tests: readonly CheckedTest[],
): { readonly total: number; readonly survivors: readonly Mutant[] } {
  const mutants: { mutant: Mutant; compiled: Compiled }[] = [];
  const add = (rule: string, change: string, next: Partial<Compiled>): void => {
    mutants.push({
      mutant: { rule, change },
      compiled: { ...compiled, ...next },
    });
  };
  compiled.rules.forEach((rule, index) => {
    const effect = FLIPPED[rule.effect];
    const flipped: CompiledRule = { ...rule, effect };
    add(rule.name, "dropped", { rules: compiled.rules.toSpliced(index, 1) });
    add(rule.name, `${rule.effect} turned into ${effect}`, {
      rules: compiled.rules.with(index, flipped),
    });
  });
  const { fallback } = compiled;
  const effect = FLIPPED[fallback.effect];
  add("default", `${fallback.effect} turned into ${effect}`, {
    fallback: { ...fallback, effect },
  });
  return {
    total: mutants.length,
    survivors: mutants
      .filter(({ compiled: mutated }) =>
        tests.every((test) => passes(test, judge(mutated, test.call))),
      )
      .map(({ mutant }) => mutant),
  };
}
