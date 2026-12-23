import { type CompareExpr, childrenOf, type Expr } from "./ast.ts";
import type { CheckedRule, Program } from "./check.ts";
import type { Policy } from "./engine.ts";
import { exprText } from "./format.ts";
import { pathText, readPath } from "./paths.ts";
import { type Fact, Solver } from "./satisfy.ts";
import {
  didYouMean,
  type PolicyDiagnostic,
  Report,
  type Span,
} from "./source.ts";
import type { ToolEffect } from "./types.ts";
import { constantOf, type Let } from "./typing.ts";
import { readHost } from "./urls.ts";

// A tool the policy will be asked about. The effect left out is unknown.
export type InventoryTool = {
  readonly name: string;
  readonly server?: string;
  readonly effect?: ToolEffect;
};

const RISKY: readonly ToolEffect[] = ["destructive", "spend", "unknown"];
const MAX_NAMED = 3;
// Each rule is held against each deny rule, up to this many pairs.
const MAX_PAIRS = 100_000;

// Each warning is something that was worked out, not something that looks
// odd. Where the reasoning runs out there is no warning.
export function lint(
  policy: Policy,
  tools?: readonly InventoryTool[],
): readonly PolicyDiagnostic[] {
  return new Linter(policy.compiled.program, tools).run();
}

class Linter {
  readonly #program: Program;
  readonly #tools: readonly InventoryTool[] | undefined;
  readonly #solver: Solver;
  readonly #report = new Report();

  constructor(program: Program, tools: readonly InventoryTool[] | undefined) {
    this.#program = program;
    this.#tools = tools;
    this.#solver = new Solver(program);
  }

  run(): readonly PolicyDiagnostic[] {
    this.#unusedLets();
    const denies: CheckedRule[] = [];
    const others: CheckedRule[] = [];
    for (const rule of this.#program.rules) {
      const { effect } = rule.item.effect;
      if (!this.#condition(rule)) continue;
      (effect === "deny" ? denies : others).push(rule);
      if (effect === "deny") this.#unguarded(rule);
      if (effect === "allow") {
        this.#unlimited(rule);
        this.#loosePatterns(rule);
      }
    }
    if (others.length * denies.length <= MAX_PAIRS) {
      for (const rule of others) this.#shadowed(rule, denies);
    }
    this.#unknownTools();
    return this.#report.diagnostics;
  }

  #warn(
    rule: CheckedRule,
    span: Span,
    code: string,
    message: string,
    hint?: string,
  ): void {
    this.#report.warn(rule.file, span, code, message, hint);
  }

  // Returns false when the rule can never match, and nothing more is worth
  // saying about it.
  #condition(rule: CheckedRule): boolean {
    const { item } = rule;
    const condition = item.when?.condition;
    const allows = item.effect.effect === "allow";
    if (!condition) {
      if (allows) {
        this.#warn(
          rule,
          item.nameSpan,
          "allows-everything",
          `rule ${item.name} allows every call that no other rule stops`,
          "say which calls with when",
        );
      }
      return true;
    }
    const holds = this.#solver.search([{ expr: condition, positive: true }]);
    if (holds && holds.live.length === 0) {
      this.#warn(
        rule,
        condition.span,
        "never-matches",
        `rule ${item.name} can never match${because(holds.conflict)}`,
      );
      return false;
    }
    this.#deadParts(rule, condition);
    const fails = this.#solver.search([{ expr: condition, positive: false }]);
    if (fails && fails.live.length === 0) {
      this.#warn(
        rule,
        condition.span,
        allows ? "allows-everything" : "always-matches",
        `the condition of rule ${item.name} is never false${because(fails.conflict, "one of", "always holds")}`,
        "x != a or x != b holds for every x; and may be meant",
      );
    }
    return true;
  }

  // A part of an or that contradicts itself is dead weight at best.
  #deadParts(rule: CheckedRule, expr: Expr): void {
    if (expr.kind === "not") {
      this.#deadParts(rule, expr.value);
      return;
    }
    if (expr.kind !== "logic") return;
    for (const item of expr.items) {
      const inner = this.#solver.search([{ expr: item, positive: true }]);
      if (item.kind === "logic" && inner && inner.live.length === 0) {
        this.#warn(
          rule,
          item.span,
          "contradiction",
          `this part can never hold${because(inner.conflict)}`,
        );
      } else this.#deadParts(rule, item);
    }
  }

  #shadowed(rule: CheckedRule, denies: readonly CheckedRule[]): void {
    const own: Fact[] = rule.item.when
      ? [{ expr: rule.item.when.condition, positive: true }]
      : [];
    const escapes = (against: readonly CheckedRule[]): boolean => {
      const facts = [...own];
      for (const { item } of against) {
        if (!item.when) return false;
        facts.push({ expr: item.when.condition, positive: false });
      }
      const found = this.#solver.search(facts);
      return found === undefined || found.live.length > 0;
    };
    const one = denies.find((deny) => !escapes([deny]));
    if (!one && (denies.length < 2 || escapes(denies))) return;
    const { name, nameSpan, effect } = rule.item;
    this.#warn(
      rule,
      nameSpan,
      "shadowed",
      one
        ? `every call that rule ${name} matches is denied by rule ${one.item.name}`
        : `every call that rule ${name} matches is denied by one of the deny rules`,
      `deny wins over ${effect.effect}, whichever comes first`,
    );
  }

  #unusedLets(): void {
    const { lets, rules } = this.#program;
    const used = new Set<string>();
    const mark = (expr: Expr): void => {
      if (expr.kind === "name") used.add(expr.name);
      for (const child of childrenOf(expr)) mark(child);
    };
    for (const { item } of rules) {
      if (item.when) mark(item.when.condition);
      for (const node of item.obligations) {
        if (node.kind === "budget") mark(node.amount);
      }
    }
    // Lets refer upward only, so from the last one back each is settled
    // before the ones it uses.
    for (const item of [...lets.values()].reverse()) {
      if (used.has(item.name)) mark(item.value);
      // An included file may offer more than one policy takes.
      else if (item.own) this.#unusedLet(item);
    }
  }

  #unusedLet(item: Let): void {
    this.#report.warn(
      item.file,
      item.nameSpan,
      "unused-let",
      `nothing uses ${item.name}`,
    );
  }

  // A deny rule that a missing argument leaves undecided, whatever else is
  // in the call, denies every call to every tool without that argument.
  #unguarded(rule: CheckedRule): void {
    const condition = rule.item.when?.condition;
    if (!condition) return;
    const outcomes = this.#withoutArgs(condition);
    if (outcomes.false || !outcomes.undecided) return;
    const need = this.#firstArg(condition);
    if (need === undefined) return;
    this.#warn(
      rule,
      rule.item.nameSpan,
      "denies-without-argument",
      `rule ${rule.item.name} denies every call that has no ${need}, to any tool`,
      `start the condition with has(${need}) and, or name the tool`,
    );
  }

  // Which of the three values the condition can take in a call with no
  // arguments. More may be listed than can happen, never fewer.
  #withoutArgs(expr: Expr): Outcomes {
    const flip = (value: Outcomes): Outcomes => ({
      true: value.false,
      false: value.true,
      undecided: value.undecided,
    });
    switch (expr.kind) {
      case "bool":
        return { true: expr.value, false: !expr.value, undecided: false };
      case "not":
        return flip(this.#withoutArgs(expr.value));
      case "name": {
        const found = this.#program.lets.get(expr.name);
        return found ? this.#withoutArgs(found.value) : EITHER;
      }
      case "logic": {
        const items = expr.items.map((item) =>
          expr.op === "and"
            ? this.#withoutArgs(item)
            : flip(this.#withoutArgs(item)),
        );
        // For and: true when all can be, false when one can be, undecided
        // when one can be and no other has to be false.
        const all: Outcomes = {
          true: items.every((item) => item.true),
          false: items.some((item) => item.false),
          undecided:
            items.some((item) => item.undecided) &&
            items.every((item) => item.true || item.undecided),
        };
        return expr.op === "and" ? all : flip(all);
      }
      case "call":
        if (expr.name === "has") {
          const path = this.#solver.pathOf(expr.args[0] as Expr);
          return path?.[0] === "args"
            ? { true: false, false: true, undecided: false }
            : EITHER;
        }
        break;
      case "fallback":
        return EITHER;
      default:
        break;
    }
    const needsArg = this.#solver
      .needs(expr)
      .some((path) => path[0] === "args");
    return needsArg ? { true: false, false: false, undecided: true } : ANYTHING;
  }

  #firstArg(expr: Expr): string | undefined {
    if (expr.kind === "access" && expr.base.kind === "name") {
      const [root, field] = this.#solver.pathOf(expr) ?? [];
      if (root === "args" && field) {
        return exprText({ ...expr, path: expr.path.slice(0, 1) });
      }
    }
    const inner =
      expr.kind === "name"
        ? [this.#program.lets.get(expr.name)?.value].filter(
            (item) => item !== undefined,
          )
        : childrenOf(expr);
    for (const child of inner) {
      const found = this.#firstArg(child);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  #unlimited(rule: CheckedRule): void {
    const { item } = rule;
    const limited = item.obligations.some(
      (node) => node.kind === "limit" || node.kind === "budget",
    );
    if (limited) return;
    const { span } = item.effect;
    const facts: Fact[] = item.when
      ? [{ expr: item.when.condition, positive: true }]
      : [];
    const equals = (name: string, value: string): Fact => ({
      positive: true,
      expr: {
        kind: "compare",
        op: "==",
        left: { kind: "name", name, span },
        right: { kind: "string", value, raw: false, span },
        ignoreCase: false,
        span,
      },
    });
    const allows = (extra: readonly Fact[]): boolean => {
      const found = this.#solver.search([...facts, ...extra]);
      return found !== undefined && found.live.length > 0;
    };
    let what: string | undefined;
    if (this.#tools) {
      const risky = this.#tools.filter((tool) => {
        const effect = tool.effect ?? "unknown";
        return (
          RISKY.includes(effect) &&
          allows([
            equals("tool", tool.name),
            equals("effect", effect),
            ...(tool.server === undefined
              ? []
              : [equals("server", tool.server)]),
          ])
        );
      });
      if (risky.length > 0) {
        const named = risky
          .slice(0, MAX_NAMED)
          .map((tool) => `${tool.name} (${tool.effect ?? "unknown"})`);
        const more = risky.length - named.length;
        what = `${named.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
      }
    } else {
      // Without an inventory, only a rule that speaks of effects says which
      // ones it takes.
      const live = this.#solver.search(facts)?.live ?? [];
      const speaks =
        live.length > 0 &&
        live.every((branch) =>
          branch.some(({ expr }) => this.#isAbout(expr, "effect")),
        );
      const effects = speaks
        ? RISKY.filter((effect) => allows([equals("effect", effect)]))
        : [];
      if (effects.length > 0) {
        what = `tools whose effect is ${effects.join(" or ")}`;
      }
    }
    if (what === undefined) return;
    this.#warn(
      rule,
      item.nameSpan,
      "unlimited",
      `rule ${item.name} allows ${what} with no limit`,
      "add limit 20 per 1h by session, or a budget",
    );
  }

  #isAbout(expr: Expr, name: string): boolean {
    return (
      expr.kind === "compare" &&
      [expr.left, expr.right].some((side) => this.#solver.keyOf(side) === name)
    );
  }

  // Patterns in an allow rule that take more than they seem to. Each warning
  // about a path or a URL shows a text that proves it.
  #loosePatterns(rule: CheckedRule): void {
    const condition = rule.item.when?.condition;
    if (!condition) return;
    const { live = [] } =
      this.#solver.search([{ expr: condition, positive: true }]) ?? {};
    const told = new Set<Expr>();
    for (const branch of live) {
      for (const { expr, positive } of branch) {
        if (!positive || expr.kind !== "compare" || told.has(expr)) continue;
        if (expr.op !== "matches" && expr.op !== "~") continue;
        const [root] = this.#solver.pathOf(expr.left) ?? [];
        if (root !== "args") continue;
        const text = this.#solver.keyOf(expr.left);
        // Another fact already reads the same argument as a path or a URL.
        const read = branch.some(
          (fact) =>
            fact.expr !== expr &&
            fact.positive &&
            fact.expr.kind === "compare" &&
            (fact.expr.op === "within"
              ? this.#solver.keyOf(fact.expr.left) === text
              : this.#solver.keyOf(fact.expr).includes(`host(${text})`)),
        );
        if (read) continue;
        const warned =
          expr.op === "~"
            ? this.#unanchored(rule, expr)
            : this.#escapable(rule, expr);
        if (warned) told.add(expr);
      }
    }
  }

  #patterns(expr: CompareExpr): readonly string[] {
    const value = constantOf(expr.right, this.#program.lets);
    const items = Array.isArray(value) ? value : [value];
    return items.filter((item) => typeof item === "string");
  }

  #unanchored(rule: CheckedRule, expr: CompareExpr): boolean {
    // With an anchor anywhere in it, the author has thought about the ends.
    const open = this.#patterns(expr).find(
      (pattern) => !/[\^$]|\\b/.test(pattern.replaceAll("[^", "[")),
    );
    if (open === undefined) return false;
    this.#warn(
      rule,
      expr.right.span,
      "unanchored",
      `"${open}" is looked for anywhere in ${exprText(expr.left)}, with anything around it`,
      "start it with ^ and end it with $",
    );
    return true;
  }

  #escapable(rule: CheckedRule, expr: CompareExpr): boolean {
    const matchers = this.#program.matchers.get(expr) ?? [];
    for (const [index, pattern] of this.#patterns(expr).entries()) {
      const matcher = matchers[index];
      if (!matcher) continue;
      const place = escapeFrom(pattern, (text) => matcher.test(text));
      if (!place) continue;
      this.#warn(
        rule,
        expr.right.span,
        place.kind === "path" ? "path-by-pattern" : "url-by-pattern",
        `"${pattern}" also matches ${place.text}, which is ${place.means}`,
        place.kind === "path"
          ? `a pattern does not resolve ..; use ${exprText(expr.left)} within [...]`
          : `compare host(${exprText(expr.left)}) instead`,
      );
      return true;
    }
    return false;
  }

  #unknownTools(): void {
    const tools = this.#tools;
    if (!tools) return;
    const names = [...new Set(tools.map((tool) => tool.name))];
    const seen = new Set<Expr>();
    const look = (rule: CheckedRule, expr: Expr): void => {
      if (seen.has(expr)) return;
      seen.add(expr);
      if (expr.kind === "name") {
        const found = this.#program.lets.get(expr.name);
        if (found) look({ ...rule, file: found.file }, found.value);
      }
      for (const child of childrenOf(expr)) look(rule, child);
      if (expr.kind !== "compare" || !this.#isAbout(expr, "tool")) return;
      const other =
        this.#solver.keyOf(expr.left) === "tool" ? expr.right : expr.left;
      const parts = other.kind === "list" ? other.items : [other];
      const matchers = this.#program.matchers.get(expr);
      for (const [index, part] of parts.entries()) {
        const value = constantOf(part, this.#program.lets);
        if (typeof value !== "string") continue;
        const matcher = matchers?.[index];
        const known = matcher
          ? names.some((name) => matcher.test(name))
          : names.includes(value);
        if (known) continue;
        // A let names its own place in its own file.
        const span = part.kind === "name" ? expr.span : part.span;
        this.#warn(
          rule,
          span,
          "unknown-tool",
          matcher
            ? `no tool in the inventory matches "${value}"`
            : `no tool in the inventory is named "${value}"`,
          matcher ? undefined : didYouMean(value, names),
        );
      }
    };
    for (const rule of this.#program.rules) {
      if (rule.item.when) look(rule, rule.item.when.condition);
    }
  }
}

type Outcomes = {
  readonly true: boolean;
  readonly false: boolean;
  readonly undecided: boolean;
};
const EITHER: Outcomes = { true: true, false: true, undecided: false };
const ANYTHING: Outcomes = { true: true, false: true, undecided: true };

function because(
  conflict: readonly string[] | undefined,
  before = "",
  after = "cannot hold together",
): string {
  if (!conflict || conflict.length === 0) return "";
  if (conflict.length === 1) return `: ${conflict[0]} cannot hold`;
  // For a condition that is never false the conflict is among the negations.
  const texts = before ? conflict.map(opposite) : conflict;
  return `: ${before ? `${before} ` : ""}${texts.join(" and ")} ${after}`;
}

function opposite(text: string): string {
  return text.startsWith("not ") ? text.slice(4) : `not (${text})`;
}

type Escape = {
  readonly kind: "path" | "url";
  readonly text: string;
  readonly means: string;
};

// Tries to write a text that the pattern takes and that leads somewhere else
// than the pattern's fixed start. Only what it finds is reported.
function escapeFrom(
  pattern: string,
  matches: (text: string) => boolean,
): Escape | undefined {
  const at = pattern.search(/[*?[{\\]/);
  if (at === -1) return undefined;
  const fixed = pattern.slice(0, at);
  const rest = pattern.slice(at).replace(/^\*+/, "");
  // The simplest text for what is left of the pattern.
  const plain = rest
    .replaceAll("**/", "")
    .replaceAll(/\*+/g, "")
    .replaceAll("?", "x");
  if (/^https?:\/\//.test(fixed)) {
    const authority = fixed.replace(/^https?:\/\//, "");
    if (authority.includes("/") || pattern[at] !== "*") return undefined;
    // https://* means any host and says so.
    if (authority === "" && !/^\.?[a-z0-9]/i.test(rest)) return undefined;
    for (const middle of [
      ".evil.test/",
      ".evil.test?",
      "evil.test/",
      "evil.test?",
    ]) {
      const text = `${fixed}${middle}${plain}`;
      const read = readHost(text);
      if (
        matches(text) &&
        read.ok &&
        /(^|\.|[a-z0-9])evil\.test$/.test(read.host)
      ) {
        return { kind: "url", text, means: `on the host ${read.host}` };
      }
    }
    return undefined;
  }
  if (!fixed.startsWith("/") || !fixed.endsWith("/") || fixed === "/") {
    return undefined;
  }
  const root = readPath(fixed);
  if (!root.ok) return undefined;
  const climb = "../".repeat(root.parts.length);
  for (const text of [
    `${fixed}${climb}etc/passwd${plain}`,
    `${fixed}..${plain}`,
  ]) {
    const path = readPath(text);
    if (!path.ok || !matches(text)) continue;
    const inside = root.parts.every(
      (part, index) => path.parts[index] === part,
    );
    if (!inside) return { kind: "path", text, means: pathText(path) };
  }
  return undefined;
}
