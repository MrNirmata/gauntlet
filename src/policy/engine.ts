import { GauntletError } from "../base/errors.ts";
import { isRecord } from "../base/json.ts";
import { type CheckedTest, check, checkTests } from "./check.ts";
import {
  type Compiled,
  type CompiledRule,
  compile,
  DEFAULT_MAX_STEPS,
  Frame,
  OutOfSteps,
} from "./compile.ts";
import { type Loader, loadFiles, memoryLoader } from "./load.ts";
import { formatDiagnostic, type PolicyDiagnostic, Report } from "./source.ts";
import type {
  CallContext,
  Decision,
  Effect,
  Obligation,
  PolicyEngine,
} from "./types.ts";
import { Undecided } from "./values.ts";

export type Outcome = "held" | "not" | "undecided";

export type RuleExplanation = {
  readonly rule: string;
  readonly effect: Effect;
  readonly outcome: Outcome;
  // Why it is undecided.
  readonly because?: string;
  // The condition, taken apart at its outermost ands.
  readonly parts: readonly {
    readonly text: string;
    readonly outcome: Outcome;
    readonly because?: string;
  }[];
};

export type Explanation = {
  readonly decision: Decision;
  readonly rules: readonly RuleExplanation[];
};

export type Policy = PolicyEngine & {
  explain(context: CallContext): Explanation;
  // For the tools in this module: tests, lint, diff.
  readonly compiled: Compiled;
};

export type LoadResult =
  | {
      readonly ok: true;
      readonly policy: Policy;
      readonly diagnostics: readonly PolicyDiagnostic[];
    }
  | { readonly ok: false; readonly diagnostics: readonly PolicyDiagnostic[] };

export type PolicyOptions = {
  readonly maxSteps?: number;
};

// Everything wrong with the policy at once. Throws only when the first file
// cannot be read.
export function loadPolicy(
  file: string,
  loader: Loader,
  options: PolicyOptions = {},
): LoadResult {
  const report = new Report();
  const loaded = loadFiles(file, loader, report);
  const program = check(loaded, report);
  const { diagnostics } = report;
  if (report.errors > 0) return { ok: false, diagnostics };
  const compiled = compile(program, options.maxSteps ?? DEFAULT_MAX_STEPS);
  return { ok: true, policy: policyOf(compiled), diagnostics };
}

// For a policy that has to be good: throws with every error in the message.
export function compilePolicy(
  text: string,
  options: PolicyOptions & {
    readonly includes?: Readonly<Record<string, string>>;
  } = {},
): Policy {
  const file = "policy";
  const loader = memoryLoader({ ...options.includes, [file]: text });
  const result = loadPolicy(file, loader, options);
  if (result.ok) return result.policy;
  throw new GauntletError(
    "invalid-config",
    `the policy does not compile\n${result.diagnostics.map(formatDiagnostic).join("")}`,
    { details: { diagnostics: result.diagnostics } },
  );
}

// Tests in a file of their own, checked against the policy they are about.
export function loadTests(
  file: string,
  loader: Loader,
  policy: Policy,
): {
  readonly tests: readonly CheckedTest[];
  readonly diagnostics: readonly PolicyDiagnostic[];
} {
  const report = new Report();
  const loaded = loadFiles(file, loader, report);
  const rules = new Set(policy.compiled.rules.map((rule) => rule.name));
  const tests = checkTests(loaded, rules, report);
  return { tests, diagnostics: report.diagnostics };
}

function policyOf(compiled: Compiled): Policy {
  return {
    digest: compiled.digest,
    name: compiled.program.name,
    compiled,
    evaluate: (context) => judge(compiled, context),
    explain: (context) => explain(compiled, context),
  };
}

type Ruled = {
  readonly rule: CompiledRule;
  readonly outcome: Outcome;
  readonly because?: string;
};

function outcomeOf(value: unknown): Pick<Ruled, "outcome" | "because"> {
  if (value instanceof Undecided) {
    return { outcome: "undecided", because: value.message };
  }
  return { outcome: value === true ? "held" : "not" };
}

function askRules(compiled: Compiled, frame: Frame): Ruled[] {
  return compiled.rules.map((rule) => ({
    rule,
    ...outcomeOf(rule.condition ? rule.condition(frame) : true),
  }));
}

function refusal(compiled: Compiled, error: unknown): Decision {
  return {
    effect: "deny",
    reason:
      error instanceof OutOfSteps
        ? `the call takes more than ${compiled.maxSteps} steps to decide`
        : "the policy could not be evaluated for this call",
    obligations: [],
    matched: [],
    policy: compiled.digest,
  };
}

// Never throws. A gateway that has to catch is a gateway that can forget to.
export function judge(compiled: Compiled, context: CallContext): Decision {
  try {
    if (!isRecord(context.args) || !isRecord(context.labels)) {
      return refusal(compiled, undefined);
    }
    const frame = new Frame(context, compiled.maxSteps);
    return decide(compiled, askRules(compiled, frame), frame);
  } catch (error) {
    return refusal(compiled, error);
  }
}

// The strictest effect wins, wherever its rule stands. An undecided rule can
// make the decision stricter and never looser, so the decision is at least as
// strict as if its condition had held, and as if it had not. A deny denies.
// An ask turns an allow into an ask, but gives nobody the right to approve a
// call that would be denied without it. An allow does not allow, and still
// brings its obligations.
function decide(
  compiled: Compiled,
  ruled: readonly Ruled[],
  frame: Frame,
): Decision {
  const matched = ruled
    .filter((item) => item.outcome === "held")
    .map((item) => item.rule.name);
  const make = (
    effect: Effect,
    reason: string,
    obligations: readonly Obligation[],
    rule?: string,
  ): Decision => ({
    effect,
    ...(rule === undefined ? {} : { rule }),
    reason,
    obligations,
    matched,
    policy: compiled.digest,
  });
  const live = ruled.filter((item) => item.outcome !== "not");
  const first = (effect: Effect, outcome: Outcome): Ruled | undefined =>
    ruled.find(
      (item) => item.rule.effect === effect && item.outcome === outcome,
    );

  const denied = first("deny", "held") ?? first("deny", "undecided");
  const denyLogs = (): readonly Obligation[] =>
    merge(
      live
        .filter((item) => item.rule.effect === "deny")
        .flatMap((item) => item.rule.fixed),
    );
  if (denied) {
    return make("deny", reasonOf(denied), denyLogs(), denied.rule.name);
  }
  const { fallback } = compiled;
  let decided = first("ask", "held") ?? first("allow", "held");
  if ((decided?.rule.effect ?? fallback.effect) === "allow") {
    decided = first("ask", "undecided") ?? decided;
  }
  if (!decided && fallback.effect === "deny") {
    return make("deny", fallbackReason(compiled, live), []);
  }

  // From here the call may run, so what it has to satisfy matters.
  const obligations: Obligation[] = [];
  for (const { rule } of live) {
    obligations.push(...rule.fixed);
    for (const budget of rule.budgets) {
      const amount = budget.amount(frame);
      const broken =
        amount instanceof Undecided
          ? amount.message
          : typeof amount !== "number"
            ? `${budget.text} is not a number`
            : amount < 0
              ? `${budget.text} is below zero`
              : undefined;
      if (broken !== undefined) {
        return make(
          "deny",
          `the budget of rule ${rule.name} could not be worked out: ${broken}`,
          [],
          rule.name,
        );
      }
      obligations.push({
        kind: "budget",
        name: budget.name,
        amount: amount as number,
        max: budget.max,
        rule: rule.name,
      });
    }
  }
  if (decided) {
    return make(
      decided.rule.effect,
      reasonOf(decided),
      merge(obligations),
      decided.rule.name,
    );
  }
  return make(
    fallback.effect,
    fallbackReason(compiled, live),
    merge(obligations),
  );
}

const VERBS: Readonly<Record<Effect, string>> = {
  allow: "allows this",
  deny: "denies this",
  ask: "asks for a person",
};

function reasonOf({ rule, because }: Ruled): string {
  if (because !== undefined) {
    return `rule ${rule.name} could not be decided: ${because}`;
  }
  return rule.reason ?? `rule ${rule.name} ${VERBS[rule.effect]}`;
}

function fallbackReason(compiled: Compiled, live: readonly Ruled[]): string {
  const reason = compiled.fallback.reason ?? "no rule matched";
  const [open] = live;
  return open ? `${reason}; ${reasonOf(open)}` : reason;
}

// Every limit stays, since each counts on its own. Two charges to one budget
// become one, the larger amount against the smaller maximum. For the rest,
// the strictest value.
function merge(all: readonly Obligation[]): readonly Obligation[] {
  const limits: Obligation[] = [];
  const budgets = new Map<string, Obligation & { kind: "budget" }>();
  const patterns = new Set<string>();
  let bytes = Number.POSITIVE_INFINITY;
  let ms = Number.POSITIVE_INFINITY;
  let level: "info" | "warn" | undefined;
  for (const item of all) {
    switch (item.kind) {
      case "limit":
        limits.push(item);
        break;
      case "budget": {
        const other = budgets.get(item.name);
        budgets.set(item.name, {
          ...(other && other.max <= item.max ? other : item),
          amount: Math.max(item.amount, other?.amount ?? 0),
        });
        break;
      }
      case "redact":
        for (const pattern of item.patterns) patterns.add(pattern);
        break;
      case "max-result-bytes":
        bytes = Math.min(bytes, item.bytes);
        break;
      case "timeout":
        ms = Math.min(ms, item.ms);
        break;
      case "log":
        if (level !== "warn") level = item.level;
    }
  }
  const merged: Obligation[] = [...limits, ...budgets.values()];
  if (patterns.size > 0)
    merged.push({ kind: "redact", patterns: [...patterns] });
  if (bytes !== Number.POSITIVE_INFINITY) {
    merged.push({ kind: "max-result-bytes", bytes });
  }
  if (ms !== Number.POSITIVE_INFINITY) merged.push({ kind: "timeout", ms });
  if (level) merged.push({ kind: "log", level });
  return merged;
}

function explain(compiled: Compiled, context: CallContext): Explanation {
  const decision = judge(compiled, context);
  try {
    const frame = new Frame(context, compiled.maxSteps);
    const ruled = askRules(compiled, frame);
    // The parts are asked again on their own, with steps of their own.
    const again = new Frame(context, compiled.maxSteps);
    return {
      decision,
      rules: ruled.map(({ rule, outcome, because }) => ({
        rule: rule.name,
        effect: rule.effect,
        outcome,
        ...(because === undefined ? {} : { because }),
        parts: rule.parts.map((part) => ({
          text: part.text,
          ...outcomeOf(part.run(again)),
        })),
      })),
    };
  } catch (error) {
    if (!(error instanceof OutOfSteps)) throw error;
    return { decision, rules: [] };
  }
}
