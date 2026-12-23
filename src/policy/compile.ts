import { invariant, unreachable } from "../base/errors.ts";
import { isRecord, type Json } from "../base/json.ts";
import type { AccessExpr, CompareExpr, Expr, RuleItem } from "./ast.ts";
import type { Meter } from "./automaton.ts";
import { BUILTINS, isUnclear } from "./builtins.ts";
import type { Fallback, Program } from "./check.ts";
import { digestOf } from "./digest.ts";
import { exprText, segmentsText } from "./format.ts";
import { type CleanPath, pathWithin, readPath } from "./paths.ts";
import type { CallContext, Effect, Obligation } from "./types.ts";
import { readCost, type Unclear } from "./unsafe.ts";
import {
  type JsonKind,
  kindName,
  kindOf,
  Undecided,
  type Value,
  WEEKDAYS,
} from "./values.ts";

// A step is one node visited, one character read, or one state of a pattern
// followed. Counting them and not milliseconds gives a call the same answer
// on every machine.
export const DEFAULT_MAX_STEPS = 5_000_000;

export class OutOfSteps extends Error {}

export class Frame {
  readonly context: CallContext;
  readonly meter: Meter;
  readonly lets: (Value | undefined)[] = [];
  readonly items: Json[] = [];
  #left: number;

  constructor(context: CallContext, maxSteps: number) {
    this.context = context;
    this.#left = maxSteps;
    this.meter = (steps) => {
      this.#left -= steps;
      if (this.#left < 0) throw new OutOfSteps();
    };
  }
}

export type Eval = (frame: Frame) => Value;

// Where in frame.items each quantifier around an expression keeps its item.
type Scope = ReadonlyMap<string, number>;
const NO_ITEMS: Scope = new Map();

export type CompiledBudget = {
  readonly name: string;
  readonly max: number;
  readonly amount: Eval;
  readonly text: string;
};

export type CompiledRule = {
  readonly name: string;
  readonly effect: Effect;
  readonly reason?: string;
  // Absent when the rule applies to every call.
  readonly condition?: Eval;
  // What the rule asks for that does not depend on the call.
  readonly fixed: readonly Obligation[];
  readonly budgets: readonly CompiledBudget[];
  // Each part of the condition that a person would check on its own.
  readonly parts: readonly { readonly text: string; readonly run: Eval }[];
};

export type Compiled = {
  readonly program: Program;
  readonly digest: string;
  readonly rules: readonly CompiledRule[];
  readonly fallback: Fallback;
  readonly maxSteps: number;
};

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

export function compile(program: Program, maxSteps: number): Compiled {
  const compiler = new Compiler(program);
  return {
    program,
    digest: digestOf(program),
    rules: program.rules.map(({ item }) => compiler.rule(item)),
    fallback: program.fallback,
    maxSteps,
  };
}

function asBool(value: Value, expr: Expr): boolean | Undecided {
  if (typeof value === "boolean" || value instanceof Undecided) return value;
  return wrongKind(expr, value, "bool");
}

// A list from the call can hold a million surprises, and each one makes a
// message. The text in it is laid out once.
const texts = new WeakMap<Expr, string>();

function textOf(expr: Expr): string {
  const known = texts.get(expr);
  if (known !== undefined) return known;
  const text = exprText(expr);
  texts.set(expr, text);
  return text;
}

function wrongKind(expr: Expr, value: Json, wanted: JsonKind): Undecided {
  return new Undecided(
    "type",
    `${textOf(expr)} is ${kindName(kindOf(value))}, where ${kindName(wanted)} is needed`,
  );
}

function unclearValue(expr: Expr, { why }: Unclear): Undecided {
  return new Undecided("value", `${textOf(expr)} ${why}`);
}

// Kleene's or. One true settles it whatever is undecided beside it.
function anyOf<T>(
  items: Iterable<T>,
  test: (item: T) => boolean | Undecided,
): boolean | Undecided {
  let undecided: Undecided | undefined;
  for (const item of items) {
    const value = test(item);
    if (value === true) return true;
    if (value !== false) undecided ??= value;
  }
  return undecided ?? false;
}

function allOf<T>(
  items: Iterable<T>,
  test: (item: T) => boolean | Undecided,
): boolean | Undecided {
  let undecided: Undecided | undefined;
  for (const item of items) {
    const value = test(item);
    if (value === false) return false;
    if (value !== true) undecided ??= value;
  }
  return undecided ?? true;
}

class Compiler {
  readonly #program: Program;
  readonly #lets = new Map<string, Eval>();
  // Every quantifier has a slot that nothing else writes. A let is worked out
  // in the middle of whatever uses it first, and its quantifiers must not
  // touch the items of the ones that are running.
  #slots = 0;

  constructor(program: Program) {
    this.#program = program;
    for (const item of program.lets.values()) {
      const value = this.#compile(item.value, NO_ITEMS);
      this.#lets.set(item.name, (frame) => {
        const known = frame.lets[item.index];
        if (known !== undefined) return known;
        const result = value(frame);
        frame.lets[item.index] = result;
        return result;
      });
    }
  }

  rule(item: RuleItem): CompiledRule {
    const fixed: Obligation[] = [];
    const budgets: CompiledBudget[] = [];
    for (const node of item.obligations) {
      switch (node.kind) {
        case "limit":
          fixed.push({
            kind: "limit",
            limit: {
              count: node.count.value,
              windowMs: node.window.ms,
              per: node.per,
            },
            rule: item.name,
          });
          break;
        case "budget":
          budgets.push({
            name: node.name.value,
            max: node.max.value,
            amount: this.#compile(node.amount, NO_ITEMS),
            text: textOf(node.amount),
          });
          break;
        case "redact":
          fixed.push({
            kind: "redact",
            patterns: node.patterns.map((pattern) => pattern.value),
          });
          break;
        case "max-result":
          fixed.push({ kind: "max-result-bytes", bytes: node.size.bytes });
          break;
        case "timeout":
          fixed.push({ kind: "timeout", ms: node.after.ms });
          break;
        case "log":
          fixed.push({ kind: "log", level: node.level });
          break;
        default:
          unreachable(node);
      }
    }
    const condition = item.when?.condition;
    const parts =
      condition?.kind === "logic" && condition.op === "and"
        ? condition.items
        : condition
          ? [condition]
          : [];
    return {
      name: item.name,
      effect: item.effect.effect,
      ...(item.effect.reason ? { reason: item.effect.reason.value } : {}),
      ...(condition ? { condition: this.#bool(condition, NO_ITEMS) } : {}),
      fixed,
      budgets,
      parts: parts.map((part) => ({
        text: textOf(part),
        run: this.#bool(part, NO_ITEMS),
      })),
    };
  }

  #bool(expr: Expr, scope: Scope): (frame: Frame) => boolean | Undecided {
    const run = this.#compile(expr, scope);
    return (frame) => asBool(run(frame), expr);
  }

  #compile(expr: Expr, scope: Scope): Eval {
    const run = this.#node(expr, scope);
    return (frame) => {
      frame.meter(1);
      return run(frame);
    };
  }

  #node(expr: Expr, scope: Scope): Eval {
    switch (expr.kind) {
      case "string":
      case "number":
      case "bool": {
        const { value } = expr;
        return () => value;
      }
      case "null":
        return () => null;
      case "duration":
      case "time": {
        const { ms } = expr;
        return () => ms;
      }
      case "size": {
        const { bytes } = expr;
        return () => bytes;
      }
      case "list": {
        const items = expr.items.map((item) => this.#compile(item, scope));
        return (frame) => {
          const values: Json[] = [];
          for (const item of items) {
            const value = item(frame);
            if (value instanceof Undecided) return value;
            values.push(value);
          }
          return values;
        };
      }
      case "name":
        return this.#name(expr.name, scope);
      case "access":
        return this.#access(expr, scope);
      case "call":
        return expr.name === "has"
          ? this.#has(expr.args[0] as AccessExpr, scope)
          : this.#call(expr, scope);
      case "quantifier": {
        const list = this.#compile(expr.list, scope);
        const slot = this.#slots;
        this.#slots += 1;
        const inner = new Map(scope).set(expr.variable, slot);
        const body = this.#bool(expr.body, inner);
        const combine = expr.op === "any" ? anyOf : allOf;
        return (frame) => {
          const items = list(frame);
          if (items instanceof Undecided) return items;
          if (!Array.isArray(items)) return wrongKind(expr.list, items, "list");
          return combine(items as readonly Json[], (item) => {
            frame.items[slot] = item;
            return body(frame);
          });
        };
      }
      case "not": {
        const value = this.#bool(expr.value, scope);
        return (frame) => {
          const result = value(frame);
          return result instanceof Undecided ? result : !result;
        };
      }
      case "logic": {
        const items = expr.items.map((item) => this.#bool(item, scope));
        const combine = expr.op === "and" ? allOf : anyOf;
        return (frame) => combine(items, (item) => item(frame));
      }
      case "negate": {
        const value = this.#number(expr.value, scope);
        return (frame) => {
          const result = value(frame);
          return result instanceof Undecided ? result : -result;
        };
      }
      case "compare":
        return this.#compare(expr, scope);
      case "arith":
        return this.#arith(expr, scope);
      case "fallback": {
        const value = this.#compile(expr.value, scope);
        const otherwise = this.#compile(expr.otherwise, scope);
        return (frame) => {
          const result = value(frame);
          return result instanceof Undecided && result.kind === "missing"
            ? otherwise(frame)
            : result;
        };
      }
      default:
        return unreachable(expr);
    }
  }

  #name(name: string, scope: Scope): Eval {
    const slot = scope.get(name);
    if (slot !== undefined) return (frame) => frame.items[slot] as Json;
    switch (name) {
      case "server":
      case "tool":
      case "principal":
      case "session":
      case "args":
      case "labels":
        return ({ context }) => context[name];
      case "effect":
        return ({ context }) => context.toolEffect;
      case "tainted":
        // Anything but a plain "trusted" counts as tainted.
        return ({ context }) => context.taint !== "trusted";
      case "time":
        return ({ context: { now } }) =>
          Number.isFinite(now)
            ? modulo(Math.floor(now / MINUTE_MS) * MINUTE_MS, DAY_MS)
            : NO_TIME;
      case "weekday":
        return ({ context: { now } }) =>
          Number.isFinite(now)
            ? // 1970-01-01 was a Thursday.
              (WEEKDAYS[modulo(Math.floor(now / DAY_MS) + 4, 7)] as string)
            : NO_TIME;
      default: {
        const value = this.#lets.get(name);
        invariant(value, `${name} passed the checker undefined`);
        return value;
      }
    }
  }

  #access(expr: AccessExpr, scope: Scope): Eval {
    const base = this.#compile(expr.base, scope);
    const steps = expr.path.map((segment, index) => {
      const before: Expr =
        index === 0 ? expr.base : { ...expr, path: expr.path.slice(0, index) };
      const text = `${textOf(expr.base)}${segmentsText(expr.path.slice(0, index + 1))}`;
      return {
        segment,
        before,
        missing: new Undecided("missing", `${text} is missing`),
      };
    });
    return (frame) => {
      let value = base(frame);
      if (value instanceof Undecided) return value;
      for (const { segment, before, missing } of steps) {
        // null is how JSON writes "nothing here", so it has no fields.
        if (value === null) return missing;
        let next: Json | undefined;
        if (segment.kind === "field") {
          if (!isRecord(value)) return wrongKind(before, value, "map");
          next = Object.hasOwn(value, segment.name)
            ? (value[segment.name] as Json | undefined)
            : undefined;
        } else {
          if (!Array.isArray(value)) return wrongKind(before, value, "list");
          next = (value as readonly Json[])[segment.index];
        }
        if (next === undefined) return missing;
        value = next;
      }
      return value;
    };
  }

  #has(expr: AccessExpr, scope: Scope): Eval {
    const read = this.#compile(expr, scope);
    return (frame) => {
      const value = read(frame);
      if (!(value instanceof Undecided)) return true;
      return value.kind === "missing" ? false : value;
    };
  }

  #call(expr: Expr & { kind: "call" }, scope: Scope): Eval {
    const builtin = BUILTINS.get(expr.name);
    invariant(builtin, `${expr.name} passed the checker undefined`);
    const args = expr.args.map((arg, index) => ({
      arg,
      kinds: builtin.params[index] as readonly JsonKind[],
      run: this.#compile(arg, scope),
    }));
    return (frame) => {
      const values: Json[] = [];
      for (const { arg, kinds, run } of args) {
        const value = run(frame);
        if (value instanceof Undecided) return value;
        if (!kinds.includes(kindOf(value))) {
          return wrongKind(arg, value, kinds[0] as JsonKind);
        }
        values.push(value);
      }
      if (builtin.alike) {
        const [first, second] = values as [Json, Json];
        if (kindOf(first) !== kindOf(second)) {
          return wrongKind(args[0]?.arg as Expr, first, kindOf(second));
        }
      }
      const result = builtin.run(values, frame.meter);
      return isUnclear(result)
        ? unclearValue(expr.args[0] as Expr, result)
        : result;
    };
  }

  #number(expr: Expr, scope: Scope): (frame: Frame) => number | Undecided {
    const run = this.#compile(expr, scope);
    return (frame) => {
      const value = run(frame);
      if (typeof value === "number" || value instanceof Undecided) return value;
      return wrongKind(expr, value, "number");
    };
  }

  #string(expr: Expr, scope: Scope): (frame: Frame) => string | Undecided {
    const run = this.#compile(expr, scope);
    return (frame) => {
      const value = run(frame);
      if (typeof value === "string" || value instanceof Undecided) return value;
      return wrongKind(expr, value, "string");
    };
  }

  #arith(expr: Expr & { kind: "arith" }, scope: Scope): Eval {
    const left = this.#number(expr.left, scope);
    const right = this.#number(expr.right, scope);
    const { op } = expr;
    return (frame) => {
      const a = left(frame);
      if (a instanceof Undecided) return a;
      const b = right(frame);
      if (b instanceof Undecided) return b;
      const result =
        op === "+" ? a + b : op === "-" ? a - b : op === "*" ? a * b : a / b;
      return Number.isFinite(result)
        ? result
        : new Undecided("value", `${textOf(expr)} is not a finite number`);
    };
  }

  #compare(expr: CompareExpr, scope: Scope): Eval {
    const { op } = expr;
    switch (op) {
      case "matches":
      case "~": {
        const text = this.#string(expr.left, scope);
        const matchers = this.#program.matchers.get(expr) ?? [];
        return (frame) => {
          const value = text(frame);
          if (value instanceof Undecided) return value;
          return matchers.some((matcher) => matcher.test(value, frame.meter));
        };
      }
      case "within":
        return this.#within(expr, scope);
      case "<":
      case "<=":
      case ">":
      case ">=": {
        const left = this.#number(expr.left, scope);
        const right = this.#number(expr.right, scope);
        return (frame) => {
          const a = left(frame);
          if (a instanceof Undecided) return a;
          const b = right(frame);
          if (b instanceof Undecided) return b;
          if (op === "<") return a < b;
          if (op === "<=") return a <= b;
          return op === ">" ? a > b : a >= b;
        };
      }
      case "==":
      case "!=":
      case "in": {
        const left = this.#compile(expr.left, scope);
        const right = this.#compile(expr.right, scope);
        // Asking whether a value is null is fair for a value of any kind.
        const types = this.#program.types;
        const nullable =
          types.get(expr.left)?.kind === "null" ||
          types.get(expr.right)?.kind === "null";
        return (frame) => {
          const a = left(frame);
          if (a instanceof Undecided) return a;
          const b = right(frame);
          if (b instanceof Undecided) return b;
          if (op === "in") {
            if (!Array.isArray(b)) return wrongKind(expr.right, b, "list");
            return anyOf(b as readonly Json[], (item) =>
              equal(a, item, expr, frame.meter),
            );
          }
          const same = nullable ? a === b : equal(a, b, expr, frame.meter);
          if (same instanceof Undecided) return same;
          return op === "==" ? same : !same;
        };
      }
      default:
        return unreachable(op);
    }
  }

  #within(expr: CompareExpr, scope: Scope): Eval {
    const text = this.#string(expr.left, scope);
    const constant = this.#program.roots.get(expr);
    const roots = this.#compile(expr.right, scope);
    const readRoots = (frame: Frame): readonly CleanPath[] | Undecided => {
      if (constant) return constant;
      const value = roots(frame);
      if (value instanceof Undecided) return value;
      const clean: CleanPath[] = [];
      for (const root of Array.isArray(value) ? value : [value]) {
        if (typeof root !== "string") {
          return wrongKind(expr.right, root as Json, "string");
        }
        frame.meter(readCost(root));
        const path = readPath(root);
        if (!path.ok) return unclearValue(expr.right, path);
        clean.push(path);
      }
      return clean;
    };
    return (frame) => {
      const value = text(frame);
      if (value instanceof Undecided) return value;
      const within = readRoots(frame);
      if (within instanceof Undecided) return within;
      frame.meter(readCost(value));
      const path = readPath(value);
      if (!path.ok) return unclearValue(expr.left, path);
      return anyOf(within, (root) => {
        frame.meter(path.cost + root.cost);
        const inside = pathWithin(path, root, expr.ignoreCase);
        return typeof inside === "boolean"
          ? inside
          : unclearValue(expr.left, inside);
      });
    };
  }
}

const NO_TIME = new Undecided("value", "the call has no valid time");

function modulo(value: number, by: number): number {
  return ((value % by) + by) % by;
}

// Two values of different kinds are not unequal, they are a surprise. A rule
// that denies env == "prod" has not been answered by ["prod"].
function equal(
  a: Json,
  b: Json,
  expr: CompareExpr,
  meter: Meter,
): boolean | Undecided {
  meter(1);
  const kind = kindOf(a);
  if (kind !== kindOf(b)) {
    return new Undecided(
      "type",
      `${textOf(expr)} compares ${kindName(kind)} with ${kindName(kindOf(b))}`,
    );
  }
  if (kind === "map") {
    return new Undecided("type", `${textOf(expr)} compares two maps`);
  }
  if (typeof a === "string" && typeof b === "string") {
    // Strings of two lengths are told apart without reading them.
    if (a.length !== b.length) return false;
    meter(a.length);
  }
  if (!Array.isArray(a) || !Array.isArray(b)) return a === b;
  if (a.length !== b.length) return false;
  return allOf(a.keys(), (index) =>
    equal(a[index] as Json, b[index] as Json, expr, meter),
  );
}
