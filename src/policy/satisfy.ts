import type { Json } from "../base/json.ts";
import type { Expr, Segment } from "./ast.ts";
import type { Matcher } from "./automaton.ts";
import type { Program } from "./check.ts";
import { exprText } from "./format.ts";
import { constantOf } from "./typing.ts";
import { VARIABLES } from "./values.ts";

// Decides whether a condition can hold, for the part of the language where
// that is cheap: a condition is spread into branches, each a list of facts
// that have to be true together, and the facts about one term are met as a
// set of values or a range. Anything else is a term of its own that may be
// true or false. So "cannot hold" is a proof, and the rest is not a claim.
//
// The rewriting stays valid with undecided conditions. Kleene's three values
// keep the laws of De Morgan and of distribution, and a branch is true only
// when each of its facts is.

export type Fact = { readonly expr: Expr; readonly positive: boolean };
export type Branch = readonly Fact[];

export type Search = {
  // The branches that no contradiction was found in.
  readonly live: readonly Branch[];
  // The first contradiction, in the policy's own words.
  readonly conflict: readonly string[] | undefined;
};

const MAX_BRANCHES = 256;
const MAX_FACTS = 128;
const MAX_KEY_CHARS = 4096;

type PathKey = readonly string[];

type Demand =
  | {
      readonly kind: "one-of";
      readonly values: readonly Json[];
      readonly positive: boolean;
    }
  | { readonly kind: "bound"; readonly op: string; readonly value: number }
  | {
      readonly kind: "pattern";
      readonly matchers: readonly Matcher[];
      readonly positive: boolean;
    };

const FLIPPED: Readonly<Record<string, string>> = {
  "<": ">",
  "<=": ">=",
  ">": "<",
  ">=": "<=",
};
const OPPOSITE: Readonly<Record<string, string>> = {
  "<": ">=",
  "<=": ">",
  ">": "<=",
  ">=": "<",
};

export class Solver {
  readonly #program: Program;
  readonly #letKeys = new Map<string, string>();

  constructor(program: Program) {
    this.#program = program;
  }

  // The branches in which every fact holds. undefined when there are too many
  // to go through, which is an answer of "do not know".
  search(facts: readonly Fact[]): Search | undefined {
    let conflict: readonly string[] | undefined;
    const prune = (branches: readonly Branch[]): Branch[] =>
      branches.filter((branch) => {
        const found = this.conflictIn(branch);
        conflict ??= found;
        return found === undefined;
      });
    const spread = (
      expr: Expr,
      positive: boolean,
    ): readonly Branch[] | undefined => {
      if (expr.kind === "bool") return expr.value === positive ? [[]] : [];
      if (expr.kind === "not") return spread(expr.value, !positive);
      if (expr.kind === "name") {
        const found = this.#program.lets.get(expr.name);
        if (found) return spread(found.value, positive);
      }
      if (expr.kind !== "logic") return [[{ expr, positive }]];
      if ((expr.op === "or") === positive) {
        const all: Branch[] = [];
        for (const item of expr.items) {
          const some = spread(item, positive);
          if (!some || all.length + some.length > MAX_BRANCHES) {
            return undefined;
          }
          all.push(...some);
        }
        return all;
      }
      return product(expr.items.map((item) => () => spread(item, positive)));
    };
    const product = (
      parts: readonly (() => readonly Branch[] | undefined)[],
    ): readonly Branch[] | undefined => {
      let all: readonly Branch[] = [[]];
      for (const part of parts) {
        const some = part();
        if (!some || all.length * some.length > MAX_BRANCHES) return undefined;
        const next = all.flatMap((left) =>
          some.map((right) => [...left, ...right]),
        );
        if (next.some((branch) => branch.length > MAX_FACTS)) return undefined;
        all = prune(next);
        if (all.length === 0) return all;
      }
      return all;
    };
    const live = product(
      facts.map((fact) => () => spread(fact.expr, fact.positive)),
    );
    return live && { live, conflict };
  }

  // Which facts of the branch cannot be true together.
  conflictIn(branch: Branch): readonly string[] | undefined {
    const terms = new Map<
      string,
      { term: Expr; demands: Demand[]; facts: Fact[] }
    >();
    const absent: { path: PathKey; fact: Fact }[] = [];
    const needed: { path: PathKey; fact: Fact }[] = [];
    for (const fact of branch) {
      const { expr, positive } = fact;
      const field = expr.kind === "call" && expr.name === "has";
      const path = field ? this.pathOf(expr.args[0] as Expr) : undefined;
      if (path) {
        (positive ? needed : absent).push({ path, fact });
        continue;
      }
      for (const need of this.needs(expr)) needed.push({ path: need, fact });
      const { term, demand } = this.#demandOf(fact);
      const key = this.keyOf(term);
      const entry = terms.get(key) ?? { term, demands: [], facts: [] };
      entry.demands.push(demand);
      entry.facts.push(fact);
      terms.set(key, entry);
    }
    for (const none of absent) {
      const clash = needed.find((need) =>
        none.path.every((part, index) => need.path[index] === part),
      );
      if (clash) return [factText(none.fact), factText(clash.fact)];
    }
    for (const { term, demands, facts } of terms.values()) {
      if (!this.#possible(term, demands)) {
        return [...new Set(facts.map(factText))];
      }
    }
    return undefined;
  }

  // The fields an expression cannot be decided without.
  needs(expr: Expr): readonly PathKey[] {
    switch (expr.kind) {
      case "access": {
        const path = this.pathOf(expr);
        return path ? [path] : this.needs(expr.base);
      }
      case "name": {
        const found = this.#program.lets.get(expr.name);
        return found ? this.needs(found.value) : [];
      }
      case "call":
        return expr.name === "has"
          ? []
          : expr.args.flatMap((arg) => this.needs(arg));
      case "quantifier":
        return this.needs(expr.list);
      case "list":
        return expr.items.flatMap((item) => this.needs(item));
      case "compare":
      case "arith":
        return [...this.needs(expr.left), ...this.needs(expr.right)];
      case "negate":
        return this.needs(expr.value);
      default:
        // One side of and, or, and ?? can settle it without the other.
        return [];
    }
  }

  // args.a.b as ["args", ".a", ".b"], or undefined for a field of something
  // that is computed or is an item of a list.
  pathOf(expr: Expr): PathKey | undefined {
    if (expr.kind !== "access" || expr.base.kind !== "name") return undefined;
    const { name } = expr.base;
    const part = (segment: Segment): string =>
      segment.kind === "field" ? `.${segment.name}` : `[${segment.index}`;
    const own = expr.path.map(part);
    if (VARIABLES.has(name)) return [name, ...own];
    const found = this.#program.lets.get(name);
    if (!found) return undefined;
    const base =
      found.value.kind === "name"
        ? [found.value.name]
        : this.pathOf(found.value);
    return base && [...base, ...own];
  }

  // One text for two spellings of one term.
  keyOf(expr: Expr): string {
    const { lets } = this.#program;
    const constant = constantOf(expr, lets);
    if (constant !== undefined) return JSON.stringify(constant);
    if (expr.kind === "name") {
      const found = lets.get(expr.name);
      if (!found) return expr.name;
      const known = this.#letKeys.get(expr.name);
      if (known !== undefined) return known;
      const full = this.keyOf(found.value);
      const key = full.length > MAX_KEY_CHARS ? `let ${expr.name}` : full;
      this.#letKeys.set(expr.name, key);
      return key;
    }
    const path = this.pathOf(expr);
    if (path) return `@${JSON.stringify(path)}`;
    const inner = (items: readonly Expr[]): string =>
      items.map((item) => this.keyOf(item)).join(",");
    switch (expr.kind) {
      case "call":
        return `${expr.name}(${inner(expr.args)})`;
      case "compare":
        return `(${expr.op}${expr.ignoreCase ? "i" : ""} ${inner([expr.left, expr.right])})`;
      case "arith":
        return `(${expr.op} ${inner([expr.left, expr.right])})`;
      case "logic":
        return `(${expr.op} ${inner(expr.items)})`;
      case "list":
        return `[${inner(expr.items)}]`;
      case "not":
      case "negate":
        return `(${expr.kind} ${inner([expr.value])})`;
      case "fallback":
        return `(?? ${inner([expr.value, expr.otherwise])})`;
      case "access":
        return `${this.keyOf(expr.base)}${expr.path.map((part) => JSON.stringify(part)).join("")}`;
      case "quantifier":
        return `${expr.op}(${expr.variable} ${inner([expr.list, expr.body])})`;
      default:
        return exprText(expr);
    }
  }

  #demandOf({ expr, positive }: Fact): { term: Expr; demand: Demand } {
    const { lets, matchers } = this.#program;
    const truth: { term: Expr; demand: Demand } = {
      term: expr,
      demand: { kind: "one-of", values: [positive], positive: true },
    };
    if (expr.kind !== "compare") return truth;
    const { op, left, right } = expr;
    if (op === "matches" || op === "~") {
      const found = matchers.get(expr);
      if (!found) return truth;
      return {
        term: left,
        demand: { kind: "pattern", matchers: found, positive },
      };
    }
    if (op === "within") return truth;
    const a = constantOf(left, lets);
    const b = constantOf(right, lets);
    if (op === "in") {
      if (!Array.isArray(b) || a !== undefined) return truth;
      return { term: left, demand: { kind: "one-of", values: b, positive } };
    }
    if ((a === undefined) === (b === undefined)) return truth;
    const term = a === undefined ? left : right;
    const value = (a === undefined ? b : a) as Json;
    if (op === "==" || op === "!=") {
      return {
        term,
        demand: {
          kind: "one-of",
          values: [value],
          positive: (op === "==") === positive,
        },
      };
    }
    if (typeof value !== "number") return truth;
    const facing = a === undefined ? op : (FLIPPED[op] as string);
    return {
      term,
      demand: {
        kind: "bound",
        op: positive ? facing : (OPPOSITE[facing] as string),
        value,
      },
    };
  }

  #possible(term: Expr, demands: readonly Demand[]): boolean {
    let values = this.#universe(term);
    for (const demand of demands) {
      if (demand.kind !== "one-of" || !demand.positive) continue;
      const wanted = new Set(demand.values.map((item) => JSON.stringify(item)));
      values = values
        ? values.filter((item) => wanted.has(JSON.stringify(item)))
        : demand.values;
    }
    if (values) {
      return values.some((value) =>
        demands.every((item) => meets(value, item)),
      );
    }
    const bounds = demands.filter((item) => item.kind === "bound");
    // A value that is compared as a number and as a text is one of them.
    if (bounds.length > 0 && demands.some((item) => item.kind === "pattern")) {
      return false;
    }
    return rangeIsOpen(this.#lattice(term), bounds, demands);
  }

  #universe(term: Expr): readonly Json[] | undefined {
    const type =
      term.kind === "name"
        ? VARIABLES.get(term.name)
        : this.#program.types.get(term);
    if (type?.kind === "bool") return [true, false];
    return type?.kind === "string" ? type.oneOf : undefined;
  }

  // Terms that only take some of the numbers.
  #lattice(term: Expr): Lattice {
    if (term.kind === "name" && term.name === "time") {
      return { step: 60_000, low: 0, high: 1439 * 60_000 };
    }
    if (
      term.kind === "call" &&
      (term.name === "size" || term.name === "count")
    ) {
      return { step: 1, low: 0, high: Number.POSITIVE_INFINITY };
    }
    return {
      step: 0,
      low: Number.NEGATIVE_INFINITY,
      high: Number.POSITIVE_INFINITY,
    };
  }
}

// step 0 means every number.
type Lattice = {
  readonly step: number;
  readonly low: number;
  readonly high: number;
};

function rangeIsOpen(
  { step, low: least, high: most }: Lattice,
  bounds: readonly (Demand & { kind: "bound" })[],
  demands: readonly Demand[],
): boolean {
  let low = { value: least, open: false };
  let high = { value: most, open: false };
  for (const { op, value } of bounds) {
    const open = op === "<" || op === ">";
    if (op === ">" || op === ">=") {
      if (value > low.value || (value === low.value && open)) {
        low = { value, open };
      }
    } else if (value < high.value || (value === high.value && open)) {
      high = { value, open };
    }
  }
  if (step > 0) {
    const down = Math.floor(high.value / step) * step;
    const up = Math.ceil(low.value / step) * step;
    high = {
      value: high.open && down === high.value ? down - step : down,
      open: false,
    };
    low = {
      value: low.open && up === low.value ? up + step : up,
      open: false,
    };
  }
  if (low.value !== high.value) return low.value < high.value;
  if (low.open || high.open) return false;
  return demands.every((item) => meets(low.value, item));
}

function meets(value: Json, demand: Demand): boolean {
  switch (demand.kind) {
    case "one-of": {
      const text = JSON.stringify(value);
      const inside = demand.values.some(
        (item) => JSON.stringify(item) === text,
      );
      return inside === demand.positive;
    }
    case "bound": {
      if (typeof value !== "number") return false;
      const { op, value: edge } = demand;
      if (op === "<") return value < edge;
      if (op === "<=") return value <= edge;
      return op === ">" ? value > edge : value >= edge;
    }
    case "pattern":
      return (
        typeof value === "string" &&
        demand.matchers.some((item) => item.test(value)) === demand.positive
      );
  }
}

export function factText({ expr, positive }: Fact): string {
  if (positive) return exprText(expr);
  return exprText({ kind: "not", value: expr, span: expr.span });
}
