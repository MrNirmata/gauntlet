import { isGauntletError, messageOf } from "../base/errors.ts";
import type { Json } from "../base/json.ts";
import {
  type AccessExpr,
  type CompareExpr,
  childrenOf,
  type Expr,
  type StringLiteral,
} from "./ast.ts";
import type { Matcher } from "./automaton.ts";
import { BUILTINS } from "./builtins.ts";
import { exprText } from "./format.ts";
import type { Loaded } from "./load.ts";
import { type CleanPath, readPath } from "./paths.ts";
import { compileGlob, compileRegex } from "./pattern.ts";
import {
  didYouMean,
  type Report,
  type SourceFile,
  type Span,
} from "./source.ts";
import {
  ANY,
  BOOL,
  BROKEN,
  type JsonKind,
  NUMBER,
  STRING,
  type Type,
  typeName,
  VARIABLES,
} from "./values.ts";

export type Let = {
  readonly index: number;
  readonly name: string;
  readonly nameSpan: Span;
  readonly file: SourceFile;
  readonly own: boolean;
  readonly value: Expr;
  readonly type: Type;
  // Its value, when that is the same for every call.
  readonly constant: Json | undefined;
  // Levels of its tree, with the lets it uses counted in.
  readonly depth: number;
};

const JSONISH: readonly Type["kind"][] = [
  "string",
  "number",
  "bool",
  "null",
  "list",
  "map",
];
const ORDERED: readonly Type["kind"][] = ["number", "duration", "size", "time"];

type Scope = ReadonlyMap<string, Type>;
export const NO_SCOPE: Scope = new Map();
const MAX_TOTAL_DEPTH = 256;
// Instructions in all patterns together. One pattern has its own limit, and a
// file has room for tens of thousands of short ones that spell out to it.
const MAX_PATTERN_SIZE = 262_144;

// The value of an expression that is the same for every call, or undefined.
export function constantOf(
  expr: Expr,
  lets: ReadonlyMap<string, Let>,
): Json | undefined {
  switch (expr.kind) {
    case "string":
    case "number":
    case "bool":
      return expr.value;
    case "null":
      return null;
    case "duration":
    case "time":
      return expr.ms;
    case "size":
      return expr.bytes;
    case "negate": {
      const value = constantOf(expr.value, lets);
      return typeof value === "number" ? -value : undefined;
    }
    case "list": {
      const items: Json[] = [];
      for (const item of expr.items) {
        const value = constantOf(item, lets);
        if (value === undefined) return undefined;
        items.push(value);
      }
      return items;
    }
    case "name":
      return lets.get(expr.name)?.constant;
    default:
      return undefined;
  }
}

function stringsOf(value: Json | undefined): readonly string[] | undefined {
  if (typeof value === "string") return [value];
  if (!Array.isArray(value)) return undefined;
  return value.every((item) => typeof item === "string") ? value : undefined;
}

// Gives every expression a type, and reports the ones that cannot have one.
export class Typing {
  protected readonly loaded: Loaded;
  protected readonly report: Report;
  protected readonly lets = new Map<string, Let>();
  protected readonly types = new Map<Expr, Type>();
  protected readonly matchers = new Map<CompareExpr, readonly Matcher[]>();
  protected readonly roots = new Map<CompareExpr, readonly CleanPath[]>();
  // The file the expression at hand is in.
  protected file: SourceFile;
  readonly #later: ReadonlySet<string>;
  #patternSize = 0;

  constructor(loaded: Loaded, report: Report) {
    this.loaded = loaded;
    this.report = report;
    this.file = loaded.entry;
    this.#later = new Set(
      loaded.items.flatMap(({ item }) =>
        item.kind === "let" ? [item.name] : [],
      ),
    );
  }

  protected error(
    span: Span,
    code: string,
    message: string,
    hint?: string,
  ): void {
    this.report.error(this.file, span, code, message, hint);
  }

  // Every pass after this one recurses through lets, so a chain of them is as
  // deep as an expression written in full.
  protected depth(expr: Expr): number {
    const measure = (part: Expr): number => {
      if (part.kind === "name") return this.lets.get(part.name)?.depth ?? 1;
      return (
        1 +
        childrenOf(part).reduce(
          (deepest, child) => Math.max(deepest, measure(child)),
          0,
        )
      );
    };
    const depth = measure(expr);
    if (depth > MAX_TOTAL_DEPTH) {
      this.error(
        expr.span,
        "too-deep",
        `with the lets it uses, this nests more than ${MAX_TOTAL_DEPTH} levels`,
      );
    }
    return Math.min(depth, MAX_TOTAL_DEPTH);
  }

  protected freeName(name: string, span: Span, scope: Scope): boolean {
    const taken = VARIABLES.has(name)
      ? "names a part of every call"
      : this.lets.has(name) || scope.has(name)
        ? "is already defined"
        : undefined;
    if (taken) this.error(span, "duplicate", `${name} ${taken}`);
    return taken === undefined;
  }

  protected type(expr: Expr, scope: Scope): Type {
    const type = this.#infer(expr, scope);
    this.types.set(expr, type);
    return type;
  }

  // Reports an operand of the wrong kind. JSON from the call passes for any
  // JSON kind and is looked at again when the call comes.
  protected want(
    expr: Expr,
    kinds: readonly Type["kind"][],
    scope: Scope,
    what: string,
  ): Type {
    const type = this.type(expr, scope);
    if (type.kind === "broken" || kinds.includes(type.kind)) return type;
    if (type.kind === "any" && kinds.some((kind) => JSONISH.includes(kind))) {
      return type;
    }
    const wanted = kinds
      .map((kind) => typeName({ kind, item: ANY } as Type))
      .join(" or ");
    this.error(
      expr.span,
      "type",
      `${what} is ${wanted}, and this is ${typeName(type)}`,
      kinds.includes("string") && type.kind === "list"
        ? "for each item, write all(item in list, ...) or any(...)"
        : undefined,
    );
    return BROKEN;
  }

  #infer(expr: Expr, scope: Scope): Type {
    switch (expr.kind) {
      case "string":
        return STRING;
      case "number":
      case "duration":
      case "size":
      case "time":
      case "bool":
      case "null":
        return { kind: expr.kind };
      case "list":
        return this.#list(expr, scope);
      case "name":
        return this.#named(expr.name, expr.span, scope);
      case "access":
        return this.#access(expr, scope);
      case "call":
        return this.#call(expr, scope);
      case "quantifier": {
        const list = this.want(expr.list, ["list"], scope, "what is searched");
        const inner = new Map(scope);
        const free = this.freeName(expr.variable, expr.list.span, scope);
        if (free) {
          const item = list.kind === "list" ? list.item : ANY;
          inner.set(expr.variable, list.kind === "broken" ? BROKEN : item);
        }
        this.want(expr.body, ["bool"], inner, "a condition");
        return BOOL;
      }
      case "not":
        this.want(expr.value, ["bool"], scope, "what follows not");
        return BOOL;
      case "logic":
        for (const item of expr.items) {
          this.want(item, ["bool"], scope, `each side of ${expr.op}`);
        }
        return BOOL;
      case "negate": {
        const type = this.want(
          expr.value,
          ["number"],
          scope,
          "what is negated",
        );
        return type.kind === "broken" ? BROKEN : NUMBER;
      }
      case "compare":
        this.#compare(expr, scope);
        return BOOL;
      case "arith":
        return this.#arith(expr, scope);
      case "fallback": {
        const left = this.type(expr.value, scope);
        const right = this.type(expr.otherwise, scope);
        if (expr.value.kind !== "access" || expr.value.base.kind !== "name") {
          this.error(
            expr.value.span,
            "bad-fallback",
            "?? takes a field that may be missing, such as args.limit",
          );
          return BROKEN;
        }
        const both = join(left, right);
        if (both) return both;
        this.error(
          expr.span,
          "type",
          `the two sides of ?? are ${typeName(left)} and ${typeName(right)}`,
          unitHint(right, expr.value),
        );
        return BROKEN;
      }
    }
  }

  #list(expr: Expr & { kind: "list" }, scope: Scope): Type {
    let item: Type | undefined;
    for (const part of expr.items) {
      const type = this.type(part, scope);
      const both = item === undefined ? type : join(item, type);
      if (both === undefined) {
        this.error(
          part.span,
          "type",
          `the list starts with ${typeName(item as Type)}, and this is ${typeName(type)}`,
        );
        return { kind: "list", item: BROKEN };
      }
      item = both;
    }
    return { kind: "list", item: item ?? BROKEN };
  }

  #named(name: string, span: Span, scope: Scope): Type {
    const known =
      scope.get(name) ?? VARIABLES.get(name) ?? this.lets.get(name)?.type;
    if (known) return known;
    if (this.loaded.broken.has(name) || this.report.full) return BROKEN;
    if (this.#later.has(name)) {
      this.error(
        span,
        "unknown-name",
        `${name} is defined below its first use`,
        "move the let up",
      );
      return BROKEN;
    }
    const names = [...scope.keys(), ...VARIABLES.keys(), ...this.lets.keys()];
    const minus = /^(.+)-/.exec(name)?.[1];
    this.error(
      span,
      "unknown-name",
      `nothing is named ${name}`,
      minus !== undefined && names.includes(minus)
        ? "a name may hold a minus sign; to subtract, put spaces around it"
        : (didYouMean(name, names) ??
            (BUILTINS.has(name)
              ? `${name} is a function; write ${name}(...)`
              : `an argument of the call is args.${name}`)),
    );
    return BROKEN;
  }

  #access(expr: AccessExpr, scope: Scope): Type {
    let type = this.type(expr.base, scope);
    for (const segment of expr.path) {
      if (type.kind === "broken" || type.kind === "any") continue;
      const wanted = segment.kind === "field" ? "map" : "list";
      if (type.kind !== wanted) {
        this.error(
          expr.span,
          "type",
          segment.kind === "field"
            ? `${typeName(type)} has no field ${segment.name}`
            : `${typeName(type)} has no numbered items`,
        );
        return BROKEN;
      }
      type = type.item;
    }
    return type;
  }

  #call(expr: Expr & { kind: "call" }, scope: Scope): Type {
    const { name, args, span } = expr;
    if (name === "has") {
      const [field] = args;
      if (field) this.type(field, scope);
      if (
        args.length !== 1 ||
        field?.kind !== "access" ||
        field.base.kind !== "name"
      ) {
        this.error(span, "bad-call", "has takes one field, as in has(args.x)");
      }
      return BOOL;
    }
    const builtin = BUILTINS.get(name);
    if (!builtin) {
      for (const arg of args) this.type(arg, scope);
      this.error(
        { start: span.start, end: span.start + name.length },
        "unknown-name",
        `there is no function ${name}`,
        didYouMean(name, ["has", ...BUILTINS.keys()]),
      );
      return BROKEN;
    }
    if (args.length !== builtin.params.length) {
      for (const arg of args) this.type(arg, scope);
      const count = builtin.params.length;
      this.error(
        span,
        "bad-call",
        `${name} takes ${count} argument${count === 1 ? "" : "s"}, not ${args.length}`,
      );
      return builtin.result;
    }
    const types = args.map((arg, index) =>
      this.want(
        arg,
        builtin.params[index] as readonly JsonKind[],
        scope,
        `the argument of ${name}`,
      ),
    );
    const [first, second] = types;
    if (builtin.alike && first && second && !join(first, second)) {
      this.error(
        span,
        "type",
        `${name} compares ${typeName(first)} with ${typeName(second)}`,
      );
    }
    return builtin.result;
  }

  #arith(expr: Expr & { kind: "arith" }, scope: Scope): Type {
    const left = this.type(expr.left, scope);
    const right = this.type(expr.right, scope);
    if (left.kind === "broken" || right.kind === "broken") return BROKEN;
    // JSON has no units, so a value from the call counts as a plain number.
    const a = left.kind === "any" ? "number" : left.kind;
    const b = right.kind === "any" ? "number" : right.kind;
    const unit = (kind: string): boolean =>
      kind === "duration" || kind === "size";
    const { op } = expr;
    if (a === "number" && b === "number") return NUMBER;
    if (op === "+" || op === "-") {
      if (a === b && unit(a)) return left;
    } else if (op === "*") {
      if (a === "number" && unit(b)) return right;
      if (unit(a) && b === "number") return left;
    } else {
      if (unit(a) && b === "number") return left;
      if (unit(a) && a === b) return NUMBER;
    }
    this.error(
      expr.span,
      "type",
      `${op} does not take ${typeName(left)} and ${typeName(right)}`,
      a === "string" && b === "string"
        ? "strings are not joined; list each one in full"
        : (unitHint(right, expr.left) ?? unitHint(left, expr.right)),
    );
    return BROKEN;
  }

  #compare(expr: CompareExpr, scope: Scope): void {
    const { op, left, right } = expr;
    if (op === "matches" || op === "~") {
      this.want(left, ["string"], scope, `the left side of ${op}`);
      this.want(right, ["string", "list"], scope, "a pattern");
      const patterns = stringsOf(constantOf(right, this.lets));
      if (patterns === undefined) {
        if (this.types.get(right)?.kind === "broken") return;
        this.error(
          right.span,
          "not-constant",
          `the right side of ${op} is a pattern or a list of patterns, written out`,
          "a pattern taken from the call would let the call choose the rule",
        );
        return;
      }
      const matchers = patterns.map((pattern) =>
        this.pattern(pattern, right, op, expr.ignoreCase),
      );
      this.matchers.set(
        expr,
        matchers.filter((item) => item !== undefined),
      );
      return;
    }
    if (op === "within") {
      this.want(left, ["string"], scope, "the left side of within");
      const type = this.want(right, ["string", "list"], scope, "a root");
      if (type.kind === "list" && !join(type.item, STRING)) {
        this.error(right.span, "type", "a root is a string");
      }
      const roots = stringsOf(constantOf(right, this.lets));
      if (!roots) return;
      if (roots.length === 0) {
        this.error(right.span, "bad-value", "there are no roots in the list");
      }
      const clean = roots.map((root) => {
        const path = readPath(root);
        if (path.ok) return path;
        this.error(right.span, "bad-value", `the root "${root}" ${path.why}`);
        return undefined;
      });
      this.roots.set(
        expr,
        clean.filter((item) => item !== undefined),
      );
      return;
    }
    const a = this.type(left, scope);
    const b = this.type(right, scope);
    if (a.kind === "broken" || b.kind === "broken") return;
    if (op === "in") {
      if (b.kind !== "list" && b.kind !== "any") {
        this.error(
          right.span,
          "type",
          `in looks through a list, and this is ${typeName(b)}`,
          b.kind === "string"
            ? "to find a part of a string, use matches or ~"
            : b.kind === "map"
              ? "to ask for a field, use has(...)"
              : undefined,
        );
        return;
      }
      this.#comparable(expr, a, b.kind === "list" ? b.item : ANY);
      return;
    }
    if (op === "==" || op === "!=") {
      this.#comparable(expr, a, b);
      return;
    }
    const kindA = a.kind === "any" ? "number" : a.kind;
    const kindB = b.kind === "any" ? "number" : b.kind;
    if (kindA !== kindB || !ORDERED.includes(kindA)) {
      this.error(
        expr.span,
        "type",
        `${op} does not compare ${typeName(a)} with ${typeName(b)}`,
        countHint(expr, a, b) ??
          unitHint(b, left) ??
          unitHint(a, right) ??
          (kindA === "string" ? "strings have no order here" : undefined),
      );
    }
  }

  #comparable(expr: CompareExpr, a: Type, b: Type): void {
    const nullable =
      (a.kind === "null" && b.kind === "any") ||
      (b.kind === "null" && a.kind === "any");
    if (nullable) return;
    if (a.kind === "map" || b.kind === "map") {
      this.error(expr.span, "type", "maps are compared field by field");
      return;
    }
    if (!join(a, b)) {
      this.error(
        expr.span,
        "type",
        `${expr.op} never holds between ${typeName(a)} and ${typeName(b)}`,
        countHint(expr, a, b) ??
          unitHint(b, expr.left) ??
          unitHint(a, expr.right),
      );
      return;
    }
    this.#spelling(a, expr.right);
    this.#spelling(b, expr.left);
  }

  // effect == "raed" is a rule that never matches.
  #spelling(type: Type, other: Expr): void {
    if (type.kind !== "string" || !type.oneOf) return;
    const parts = other.kind === "list" ? other.items : [other];
    for (const part of parts) {
      const value = constantOf(part, this.lets);
      for (const word of stringsOf(value) ?? []) {
        if (type.oneOf.includes(word)) continue;
        this.error(
          part.span,
          "bad-value",
          `"${word}" is never the value here`,
          didYouMean(word, type.oneOf) ??
            `it is one of ${type.oneOf.join(", ")}`,
        );
      }
    }
  }

  protected pattern(
    source: string,
    at: Expr | StringLiteral,
    op: "matches" | "~",
    ignoreCase: boolean,
  ): Matcher | undefined {
    // Said once. The policy does not load, so the rest need not be built.
    if (this.#patternSize > MAX_PATTERN_SIZE) return undefined;
    try {
      const matcher =
        op === "matches"
          ? compileGlob(source, ignoreCase)
          : compileRegex(source, ignoreCase);
      this.#patternSize += matcher.size;
      if (this.#patternSize > MAX_PATTERN_SIZE) {
        this.error(
          at.span,
          "too-large",
          "the patterns of the policy are too large together",
          `they spell out to at most ${MAX_PATTERN_SIZE} steps`,
        );
      }
      return matcher;
    } catch (error) {
      if (!isGauntletError(error)) throw error;
      this.error(at.span, "bad-pattern", `"${source}": ${messageOf(error)}`);
      return undefined;
    }
  }
}

// The type that covers both, or undefined when nothing does.
function join(a: Type, b: Type): Type | undefined {
  if (a.kind === "broken" || b.kind === "broken") return BROKEN;
  if (a.kind === "any" || b.kind === "any") {
    const other = a.kind === "any" ? b : a;
    return other.kind === "any" || JSONISH.includes(other.kind)
      ? ANY
      : undefined;
  }
  if (a.kind !== b.kind) return undefined;
  if ((a.kind === "list" || a.kind === "map") && a.kind === b.kind) {
    const item = join(a.item, b.item);
    return item && { kind: a.kind, item };
  }
  return a.kind === "string" ? STRING : a;
}

// For a number from the call against a value with a unit.
function unitHint(unit: Type, plain: Expr): string | undefined {
  if (unit.kind !== "duration" && unit.kind !== "size") return undefined;
  const text = exprText(plain);
  return unit.kind === "duration"
    ? `JSON has no units; if ${text} is in seconds, write ${text} * 1s`
    : `JSON has no units; if ${text} is in bytes, write ${text} * 1B`;
}

function countHint(expr: CompareExpr, a: Type, b: Type): string | undefined {
  const sized = [expr.left, expr.right].some(
    (side) => side.kind === "call" && side.name === "size",
  );
  return sized && (a.kind === "number" || b.kind === "number")
    ? "size is in bytes, as in size(x) < 64KB; count(x) is the number of items"
    : undefined;
}
