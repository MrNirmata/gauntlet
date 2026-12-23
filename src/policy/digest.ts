import { unreachable } from "../base/errors.ts";
import { digest } from "../base/json.ts";
import type { Expr } from "./ast.ts";
import type { Program } from "./check.ts";

// Goes up with every change after which some policy could decide some call
// differently: a journal says which policy decided, and that has to include
// how it was read. semantics.test.ts fails when the decisions move and this
// does not.
export const SEMANTICS = 2;

// What the policy means, without what it is written like: no comments, no
// positions, units worked out, variables by number, and only the lets that
// are used, in the order they are met.
export function digestOf(program: Program): string {
  const order = new Map<string, number>();
  const bodies: unknown[] = [];
  const canonical = (expr: Expr, scope: readonly string[]): unknown => {
    const inner = (item: Expr): unknown => canonical(item, scope);
    switch (expr.kind) {
      case "string":
      case "number":
      case "bool":
        return expr.value;
      case "null":
        return null;
      case "duration":
      case "time":
        return [expr.kind, expr.ms];
      case "size":
        return [expr.kind, expr.bytes];
      case "list":
        return ["list", ...expr.items.map(inner)];
      case "name": {
        const slot = scope.indexOf(expr.name);
        if (slot !== -1) return ["item", slot];
        const found = program.lets.get(expr.name);
        if (!found) return ["name", expr.name];
        let index = order.get(expr.name);
        if (index === undefined) {
          const body = canonical(found.value, []);
          index = order.size;
          order.set(expr.name, index);
          bodies.push(body);
        }
        return ["let", index];
      }
      case "access":
        return [
          "access",
          inner(expr.base),
          ...expr.path.map((part) =>
            part.kind === "field" ? part.name : part.index,
          ),
        ];
      case "call":
        return ["call", expr.name, ...expr.args.map(inner)];
      case "quantifier":
        return [
          expr.op,
          inner(expr.list),
          canonical(expr.body, [...scope, expr.variable]),
        ];
      case "not":
      case "negate":
        return [expr.kind, inner(expr.value)];
      case "logic":
        return [expr.op, ...expr.items.map(inner)];
      case "compare":
        return [expr.op, inner(expr.left), inner(expr.right), expr.ignoreCase];
      case "arith":
        return [expr.op, inner(expr.left), inner(expr.right)];
      case "fallback":
        return ["??", inner(expr.value), inner(expr.otherwise)];
      default:
        return unreachable(expr);
    }
  };
  const rules = program.rules.map(({ item }) => ({
    name: item.name,
    when: item.when && canonical(item.when.condition, []),
    effect: item.effect.effect,
    reason: item.effect.reason?.value,
    obligations: item.obligations.map((node) => {
      switch (node.kind) {
        case "limit":
          return ["limit", node.count.value, node.window.ms, node.per];
        case "budget":
          return [
            "budget",
            node.name.value,
            canonical(node.amount, []),
            node.max.value,
          ];
        case "redact":
          return ["redact", ...node.patterns.map((item) => item.value)];
        case "max-result":
          return ["max-result", node.size.bytes];
        case "timeout":
          return ["timeout", node.after.ms];
        case "log":
          return ["log", node.level];
        default:
          return unreachable(node);
      }
    }),
  }));
  return digest({
    semantics: SEMANTICS,
    name: program.name,
    default: {
      effect: program.fallback.effect,
      reason: program.fallback.reason,
    },
    rules,
    lets: bodies,
  });
}
