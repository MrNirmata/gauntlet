import path from "node:path";
import type { Json } from "../../src/base/json.ts";
import type { Expr, PolicyFile, RuleItem } from "../../src/policy/ast.ts";
import type { CallContext, Effect } from "../../src/policy/types.ts";

// The semantics written down a second time, as plainly as they can be: every
// operand is worked out, nothing is skipped, nothing is counted, and patterns
// go to RegExp. Only for the small inputs the generator makes.

export type Known = { readonly value: Json };
export type Answer = Known | "missing" | "bad";

const known = (value: Json): Known => ({ value });
const isKnown = (answer: Answer): answer is Known => typeof answer === "object";

function truth(answer: Answer): boolean | "undecided" {
  if (!isKnown(answer)) return "undecided";
  return typeof answer.value === "boolean" ? answer.value : "undecided";
}

function either(values: readonly (boolean | "undecided")[]): Answer {
  if (values.includes(true)) return known(true);
  return values.includes("undecided") ? "bad" : known(false);
}

function every(values: readonly (boolean | "undecided")[]): Answer {
  if (values.includes(false)) return known(false);
  return values.includes("undecided") ? "bad" : known(true);
}

function same(a: Json, b: Json): boolean | "undecided" {
  if (a === null || b === null) return a === b ? true : "undecided";
  if (typeof a !== typeof b || Array.isArray(a) !== Array.isArray(b)) {
    return "undecided";
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return truth(every(a.map((item, index) => same(item, b[index]))));
  }
  return typeof a === "object" ? "undecided" : a === b;
}

// By trying every split, which is slow and hard to get wrong.
export function naiveGlob(pattern: string, text: string): boolean {
  if (pattern === "") return text === "";
  const splits = (rest: string, slash: boolean): boolean => {
    for (let index = 0; index <= text.length; index += 1) {
      if (!slash && text.slice(0, index).includes("/")) return false;
      if (naiveGlob(rest, text.slice(index))) return true;
    }
    return false;
  };
  if (pattern.startsWith("**/")) {
    return (
      naiveGlob(pattern.slice(3), text) ||
      [...text].some(
        (char, index) =>
          char === "/" && naiveGlob(pattern.slice(3), text.slice(index + 1)),
      )
    );
  }
  if (pattern.startsWith("**")) return splits(pattern.slice(2), true);
  if (pattern.startsWith("*")) return splits(pattern.slice(1), false);
  if (pattern.startsWith("{")) {
    const close = pattern.indexOf("}");
    return pattern
      .slice(1, close)
      .split(",")
      .some((part) => naiveGlob(part + pattern.slice(close + 1), text));
  }
  if (text === "") return false;
  const rest = text.slice(1);
  if (pattern.startsWith("?")) {
    return text[0] !== "/" && naiveGlob(pattern.slice(1), rest);
  }
  if (pattern.startsWith("[!")) {
    const close = pattern.indexOf("]");
    const inside = pattern.slice(2, close).includes(text[0] as string);
    return (
      !inside && text[0] !== "/" && naiveGlob(pattern.slice(close + 1), rest)
    );
  }
  return pattern[0] === text[0] && naiveGlob(pattern.slice(1), rest);
}

function inside(text: string, root: string): boolean | "undecided" {
  if (!path.posix.isAbsolute(text)) return "undecided";
  const relative = path.posix.relative(root, text);
  return relative !== ".." && !relative.startsWith("../");
}

type Lets = ReadonlyMap<string, Expr>;

function answer(
  expr: Expr,
  call: CallContext,
  items: Readonly<Record<string, Json>>,
  lets: Lets,
): Answer {
  const ask = (part: Expr): Answer => answer(part, call, items, lets);
  switch (expr.kind) {
    case "string":
    case "number":
    case "bool":
      return known(expr.value);
    case "name": {
      // A let is worked out again wherever it is used, and sees no items.
      const named = lets.get(expr.name);
      if (named) return answer(named, call, {}, lets);
      if (expr.name === "tool") return known(call.tool);
      if (expr.name === "tainted") return known(call.taint === "untrusted");
      if (expr.name === "args") return known(call.args);
      if (expr.name === "labels") return known(call.labels);
      return known(items[expr.name] as Json);
    }
    case "access": {
      let at = ask(expr.base);
      for (const part of expr.path) {
        if (!isKnown(at) || part.kind !== "field") return at;
        const { value } = at;
        if (value === null) return "missing";
        if (typeof value !== "object" || Array.isArray(value)) return "bad";
        const next = (value as Record<string, Json>)[part.name];
        at = next === undefined ? "missing" : known(next);
      }
      return at;
    }
    case "list": {
      const parts = expr.items.map(ask);
      return (
        parts.find((part) => !isKnown(part)) ??
        known(parts.map((part) => (part as Known).value))
      );
    }
    case "call": {
      const [part] = expr.args.map(ask);
      if (expr.name === "has") {
        if (part === "bad" || part === undefined) return "bad";
        return known(part !== "missing");
      }
      if (part === undefined || !isKnown(part)) return part ?? "bad";
      const { value } = part;
      if (typeof value !== "object" || value === null) return "bad";
      return known(Object.keys(value).length);
    }
    case "fallback": {
      const value = ask(expr.value);
      return value === "missing" ? ask(expr.otherwise) : value;
    }
    case "negate": {
      const value = ask(expr.value);
      if (!isKnown(value)) return value;
      return typeof value.value === "number" ? known(-value.value) : "bad";
    }
    case "not": {
      const value = truth(ask(expr.value));
      return value === "undecided" ? "bad" : known(!value);
    }
    case "logic": {
      const values = expr.items.map((item) => truth(ask(item)));
      return expr.op === "and" ? every(values) : either(values);
    }
    case "quantifier": {
      const list = ask(expr.list);
      if (!isKnown(list) || !Array.isArray(list.value)) return "bad";
      const values = list.value.map((item: Json) =>
        truth(
          answer(expr.body, call, { ...items, [expr.variable]: item }, lets),
        ),
      );
      return expr.op === "all" ? every(values) : either(values);
    }
    case "arith":
    case "compare": {
      const left = ask(expr.left);
      const right = ask(expr.right);
      if (!isKnown(left) || !isKnown(right)) {
        return left === "missing" || (isKnown(left) && right === "missing")
          ? "missing"
          : "bad";
      }
      const result = combine(expr, left.value, right.value);
      return result === "undecided" ? "bad" : known(result);
    }
    default:
      throw new Error(`the generator does not make ${expr.kind}`);
  }
}

function combine(
  { kind, op }: { readonly kind: "arith" | "compare"; readonly op: string },
  a: Json,
  b: Json,
): Json | "undecided" {
  if (kind === "compare") {
    if (op === "==") return same(a, b);
    if (op === "!=") {
      const equal = same(a, b);
      return equal === "undecided" ? equal : !equal;
    }
    if (op === "in") {
      if (!Array.isArray(b)) return "undecided";
      const found = either(b.map((item: Json) => same(a, item)));
      return isKnown(found) ? found.value : "undecided";
    }
    if (op === "matches" || op === "~" || op === "within") {
      if (typeof a !== "string") return "undecided";
      const wanted = (Array.isArray(b) ? b : [b]) as string[];
      if (op === "matches") return wanted.some((item) => naiveGlob(item, a));
      if (op === "~")
        return wanted.some((item) => new RegExp(item, "u").test(a));
      const found = either(wanted.map((root) => inside(a, root)));
      return isKnown(found) ? found.value : "undecided";
    }
  }
  if (typeof a !== "number" || typeof b !== "number") return "undecided";
  const number = { "+": a + b, "-": a - b, "*": a * b, "/": a / b }[op];
  if (number !== undefined)
    return Number.isFinite(number) ? number : "undecided";
  return (
    { "<": a < b, "<=": a <= b, ">": a > b, ">=": a >= b }[op] ?? "undecided"
  );
}

export type ReferenceDecision = {
  readonly effect: Effect;
  readonly rule: string | undefined;
  readonly matched: readonly string[];
  // Which rules' limits apply, and what each budget is charged.
  readonly limits: readonly string[];
  readonly budgets: Readonly<Record<string, readonly [number, number]>>;
};

export function decideNaively(
  file: PolicyFile,
  call: CallContext,
): ReferenceDecision {
  const rules = file.items.filter(
    (item): item is RuleItem => item.kind === "rule",
  );
  const fallback = file.items.find((item) => item.kind === "default");
  const lets: Lets = new Map(
    file.items.flatMap((item) =>
      item.kind === "let" ? [[item.name, item.value] as const] : [],
    ),
  );
  const outcome = new Map(
    rules.map((rule) => [
      rule.name,
      rule.when ? truth(answer(rule.when.condition, call, {}, lets)) : true,
    ]),
  );
  const matched = rules
    .filter((rule) => outcome.get(rule.name) === true)
    .map((rule) => rule.name);
  const first = (effect: Effect, value: boolean | "undecided") =>
    rules.find(
      (rule) =>
        rule.effect.effect === effect && outcome.get(rule.name) === value,
    );
  const denied = (rule: string | undefined): ReferenceDecision => ({
    effect: "deny",
    rule,
    matched,
    limits: [],
    budgets: {},
  });
  const deny = first("deny", true) ?? first("deny", "undecided");
  if (deny) return denied(deny.name);
  const settled = first("ask", true) ?? first("allow", true);
  const without = settled?.effect.effect ?? fallback?.effect ?? "deny";
  const doubt = without === "allow" ? first("ask", "undecided") : undefined;
  const winner = doubt ?? settled;
  const effect = winner?.effect.effect ?? without;
  if (effect === "deny") return denied(undefined);
  const limits: string[] = [];
  const budgets: Record<string, readonly [number, number]> = {};
  for (const rule of rules) {
    if (outcome.get(rule.name) === false) continue;
    for (const node of rule.obligations) {
      if (node.kind === "limit") limits.push(rule.name);
      if (node.kind !== "budget") continue;
      const amount = answer(node.amount, call, {}, lets);
      if (!isKnown(amount) || typeof amount.value !== "number") {
        return denied(rule.name);
      }
      if (amount.value < 0) return denied(rule.name);
      const [charged, most] = budgets[node.name.value] ?? [
        0,
        Number.POSITIVE_INFINITY,
      ];
      budgets[node.name.value] = [
        Math.max(charged, amount.value),
        Math.min(most, node.max.value),
      ];
    }
  }
  return { effect, rule: winner?.name, matched, limits, budgets };
}
