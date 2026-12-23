import type { Json, JsonObject } from "../../src/base/json.ts";
import type { Prng } from "../../src/base/prng.ts";
import type {
  Data,
  Expr,
  Item,
  ObligationNode,
  PolicyFile,
  Segment,
  StringLiteral,
} from "../../src/policy/ast.ts";
import type { CallContext } from "../../src/policy/types.ts";

const span = { start: 0, end: 0 };
const trivia = { leading: [], blankBefore: false };

const WORDS = [
  "a",
  "path",
  "limit",
  "per",
  "max",
  "case",
  "dry-run",
  "x1",
  "_q",
  "ignoring",
];
// Reserved words are fine after a dot and as a key.
const FIELDS = [...WORDS, "in", "rule", "not", "with space", "é", "", "7"];
const TEXTS = [
  "",
  "prod",
  "it's",
  'say "hi"',
  "back\\slash",
  "tab\tline\nend\r",
  "\u202egnp",
  "\u0000",
  "émoji 🙂",
  "\u2028",
  "\\d+",
  "/srv/**",
];

function text(prng: Prng): StringLiteral {
  const value = prng.pick(TEXTS);
  const raw = !/['\p{Cc}\p{Cf}\p{Zl}]/u.test(value) && prng.chance(0.5);
  return { kind: "string", value, raw, span };
}

function number(prng: Prng): Expr & { kind: "number" } {
  const written = prng.pick(["0", "7", "20", "1.50", "0.0000001", "100000"]);
  return { kind: "number", value: Number(written), text: written, span };
}

function duration(prng: Prng): Expr & { kind: "duration" } {
  const [ms, written] = prng.pick([
    [90_000, "90s"],
    [5, "5ms"],
    [5_400_000, "1.5h"],
    [60_000, "1m"],
    [86_400_000, "1d"],
  ] as const);
  return { kind: "duration", ms, text: written, span };
}

function size(prng: Prng): Expr & { kind: "size" } {
  const [bytes, written] = prng.pick([
    [64_000, "64KB"],
    [1024, "1KiB"],
    [3, "3B"],
  ] as const);
  return { kind: "size", bytes, text: written, span };
}

function path(prng: Prng): Segment[] {
  return Array.from({ length: 1 + prng.int(3) }, () =>
    prng.chance(0.75)
      ? { kind: "field", name: prng.pick(FIELDS) }
      : { kind: "index", index: prng.int(4) },
  );
}

// Any tree the grammar can write, with no regard for types.
export function anyExpr(prng: Prng, depth: number): Expr {
  const inner = (): Expr => anyExpr(prng, depth - 1);
  const several = (least: number): Expr[] =>
    Array.from({ length: least + prng.int(3) }, inner);
  if (depth <= 0) {
    return prng.pick([
      () => text(prng),
      () => number(prng),
      () => duration(prng),
      () => size(prng),
      (): Expr => ({ kind: "time", ms: 34_200_000, text: "09:30", span }),
      (): Expr => ({ kind: "bool", value: prng.chance(0.5), span }),
      (): Expr => ({ kind: "null", span }),
      (): Expr => ({ kind: "name", name: prng.pick(WORDS), span }),
    ])();
  }
  return prng.pick([
    (): Expr => ({ kind: "list", items: several(0), span }),
    (): Expr => {
      const base = inner();
      return base.kind === "access"
        ? base
        : { kind: "access", base, path: path(prng), span };
    },
    (): Expr => ({
      kind: "call",
      name: prng.pick(WORDS),
      args: several(0),
      span,
    }),
    (): Expr => ({
      kind: "quantifier",
      op: prng.pick(["any", "all"]),
      variable: prng.pick(WORDS),
      list: inner(),
      body: inner(),
      span,
    }),
    (): Expr => ({ kind: "not", value: inner(), span }),
    (): Expr => ({ kind: "negate", value: inner(), span }),
    (): Expr => ({
      kind: "logic",
      op: prng.pick(["and", "or"]),
      items: several(2),
      span,
    }),
    (): Expr => {
      const op = prng.pick([
        "==",
        "!=",
        "<",
        "<=",
        ">",
        ">=",
        "in",
        "within",
        "matches",
        "~",
      ] as const);
      const folds = op === "within" || op === "matches" || op === "~";
      return {
        kind: "compare",
        op,
        left: inner(),
        right: inner(),
        ignoreCase: folds && prng.chance(0.3),
        span,
      };
    },
    (): Expr => ({
      kind: "arith",
      op: prng.pick(["+", "-", "*", "/"]),
      left: inner(),
      right: inner(),
      span,
    }),
    (): Expr => ({
      kind: "fallback",
      value: inner(),
      otherwise: inner(),
      span,
    }),
  ])();
}

function obligation(prng: Prng): ObligationNode {
  return prng.pick([
    (): ObligationNode => ({
      kind: "limit",
      count: number(prng),
      window: duration(prng),
      per: prng.pick(["session", "principal", "tool", "global"]),
      span,
      trivia,
    }),
    (): ObligationNode => ({
      kind: "budget",
      name: text(prng),
      amount: anyExpr(prng, prng.int(3)),
      max: number(prng),
      span,
      trivia,
    }),
    (): ObligationNode => ({
      kind: "redact",
      patterns: Array.from({ length: 1 + prng.int(8) }, () => text(prng)),
      span,
      trivia,
    }),
    (): ObligationNode => ({
      kind: "max-result",
      size: size(prng),
      span,
      trivia,
    }),
    (): ObligationNode => ({
      kind: "timeout",
      after: duration(prng),
      span,
      trivia,
    }),
    (): ObligationNode => ({
      kind: "log",
      level: prng.pick(["info", "warn"]),
      span,
      trivia,
    }),
  ])();
}

function data(prng: Prng, depth: number): Data {
  if (depth <= 0 || prng.chance(0.4)) {
    return prng.pick([
      (): Data => text(prng),
      (): Data => number(prng),
      (): Data => ({ kind: "number", value: -1.5, text: "-1.5", span }),
      (): Data => ({ kind: "bool", value: true, span }),
      (): Data => ({ kind: "null", span }),
    ])();
  }
  const count = prng.int(4);
  if (prng.chance(0.5)) {
    const items = Array.from({ length: count }, () => data(prng, depth - 1));
    return { kind: "items", items, span };
  }
  const names = prng.shuffle([...FIELDS]).slice(0, count);
  return {
    kind: "fields",
    fields: names.map((name) => ({ name, value: data(prng, depth - 1), span })),
    span,
  };
}

export function anyFile(prng: Prng): PolicyFile {
  const effect = () => prng.pick(["allow", "deny", "ask"] as const);
  const reason = () => (prng.chance(0.5) ? { reason: text(prng) } : {});
  const makers: (() => Item)[] = [
    () => ({ kind: "policy", name: text(prng), span, trivia }),
    () => ({ kind: "include", path: text(prng), span, trivia }),
    () => ({
      kind: "let",
      name: prng.pick(WORDS),
      nameSpan: span,
      value: anyExpr(prng, prng.int(5)),
      span,
      trivia,
    }),
    () => ({ kind: "default", effect: effect(), ...reason(), span, trivia }),
    () => ({
      kind: "rule",
      name: prng.pick(WORDS),
      nameSpan: span,
      ...(prng.chance(0.8)
        ? { when: { condition: anyExpr(prng, prng.int(5)), span, trivia } }
        : {}),
      effect: { effect: effect(), ...reason(), span, trivia },
      obligations: Array.from({ length: prng.int(3) }, () => obligation(prng)),
      dangling: [],
      span,
      trivia,
    }),
    () => ({
      kind: "test",
      name: prng.pick(TEXTS),
      call: {
        fields: prng
          .shuffle([...FIELDS])
          .slice(0, prng.int(4))
          .map((name) => ({ name, value: data(prng, 3), span, trivia })),
        dangling: [],
        span,
        trivia,
      },
      expect: {
        effect: effect(),
        ...(prng.chance(0.5)
          ? { by: { name: prng.pick([...WORDS, "default"]), span } }
          : {}),
        span,
        trivia,
      },
      dangling: [],
      span,
      trivia,
    }),
  ];
  return {
    items: Array.from({ length: prng.int(6) }, () => prng.pick(makers)()),
    dangling: [],
  };
}

// The tree without places and comments, to compare two of them.
export function bare(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(bare);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(
        ([key]) => !["span", "nameSpan", "trivia", "dangling"].includes(key),
      )
      .map(([key, item]) => [key, bare(item)]),
  );
}

// Policies that pass the checker, over a few fields that calls get wrong in
// every way: left out, null, and of another type.

type Want = "bool" | "number" | "string" | "list";

const access = (name: string, ...fields: string[]): Expr => ({
  kind: "access",
  base: { kind: "name", name, span },
  path: fields.map((field) => ({ kind: "field", name: field })),
  span,
});
const literal = (value: string): StringLiteral => ({
  kind: "string",
  value,
  raw: false,
  span,
});

const STRINGS = ["prod", "dev", "/srv/work/a", "/etc/passwd", "aab", "x"];
export const GLOBS = [
  "*",
  "a*b",
  "/srv/**",
  "**/a",
  "?",
  "{prod,dev}",
  "[!a]*",
];
export const REGEXES = [
  "^a+b$",
  "o",
  "(pro|de)[dv]",
  "^/srv/",
  "^$",
  "\\bwork",
];
const ROOTS = ["/srv", "/srv/work", "/"];

export function typedExpr(
  prng: Prng,
  want: Want,
  depth: number,
  items: readonly string[] = [],
): Expr {
  const make = (kind: Want): Expr => typedExpr(prng, kind, depth - 1, items);
  const compare = (
    op: (Expr & { kind: "compare" })["op"],
    left: Expr,
    right: Expr,
  ): Expr => ({ kind: "compare", op, left, right, ignoreCase: false, span });
  if (want === "string") {
    const item = items.length > 0 && prng.chance(0.4);
    if (item) return { kind: "name", name: prng.pick(items), span };
    const pick = prng.int(depth > 0 ? 6 : 4);
    if (pick === 0) return literal(prng.pick(STRINGS));
    if (pick === 1) return { kind: "name", name: "tool", span };
    if (pick === 2) return access("labels", "env");
    if (pick === 3) return access("args", prng.pick(["s", "t", "n"]));
    if (pick === 4) return access("args", "o", "s");
    return {
      kind: "fallback",
      value: access("args", prng.pick(["s", "o"])),
      otherwise: make("string"),
      span,
    };
  }
  if (want === "number") {
    const pick = prng.int(depth > 0 ? 6 : 2);
    if (pick === 0) return number(prng);
    if (pick === 1) return access("args", prng.pick(["n", "m", "s"]));
    if (pick === 2) return { kind: "negate", value: make("number"), span };
    if (pick === 3) {
      return { kind: "call", name: "count", args: [make("list")], span };
    }
    if (pick === 4) {
      return {
        kind: "fallback",
        value: access("args", "n"),
        otherwise: make("number"),
        span,
      };
    }
    return {
      kind: "arith",
      op: prng.pick(["+", "-", "*", "/"]),
      left: make("number"),
      right: make("number"),
      span,
    };
  }
  if (want === "list") {
    if (prng.chance(0.6)) return access("args", prng.pick(["l", "l", "s"]));
    const list = Array.from({ length: prng.int(4) }, () => make("string"));
    return { kind: "list", items: list, span };
  }
  const pick = prng.int(depth > 0 ? 13 : 4);
  switch (pick) {
    case 0:
      return { kind: "bool", value: prng.chance(0.5), span };
    case 1:
      return { kind: "name", name: "tainted", span };
    case 2:
      return access("args", prng.pick(["b", "b", "n"]));
    case 3:
      return {
        kind: "call",
        name: "has",
        args: [
          prng.chance(0.5)
            ? access("args", prng.pick(["s", "n", "o"]))
            : access("args", "o", "s"),
        ],
        span,
      };
    case 4:
      return { kind: "not", value: make("bool"), span };
    case 5:
    case 6:
    case 7:
      return {
        kind: "logic",
        op: prng.pick(["and", "or"]),
        items: Array.from({ length: 2 + prng.int(2) }, () => make("bool")),
        span,
      };
    case 8:
      return compare(prng.pick(["==", "!="]), make("string"), make("string"));
    case 9:
      return compare(
        prng.pick(["==", "!=", "<", "<=", ">", ">="]),
        make("number"),
        make("number"),
      );
    case 10:
      return compare("in", make("string"), make("list"));
    case 11: {
      const op = prng.pick(["matches", "~", "within"] as const);
      const pool = { matches: GLOBS, "~": REGEXES, within: ROOTS }[op];
      const right = prng.chance(0.5)
        ? literal(prng.pick(pool))
        : {
            kind: "list" as const,
            items: [literal(prng.pick(pool)), literal(prng.pick(pool))],
            span,
          };
      return compare(op, make("string"), right);
    }
    default: {
      const variable = `i${items.length}`;
      return {
        kind: "quantifier",
        op: prng.pick(["any", "all"]),
        variable,
        list: make("list"),
        body: typedExpr(prng, "bool", depth - 1, [...items, variable]),
        span,
      };
    }
  }
}

export function typedFile(prng: Prng): PolicyFile {
  const rules = Array.from({ length: 1 + prng.int(5) }, (_, index): Item => {
    const effect = prng.pick(["allow", "allow", "ask", "deny"] as const);
    return {
      kind: "rule",
      name: `r${index}`,
      nameSpan: span,
      ...(prng.chance(0.95)
        ? {
            when: {
              condition: typedExpr(prng, "bool", 1 + prng.int(3)),
              span,
              trivia,
            },
          }
        : {}),
      effect: { effect, span, trivia },
      obligations:
        effect === "deny" || prng.chance(0.4)
          ? []
          : [
              {
                kind: "limit",
                count: { kind: "number", value: 3, text: "3", span },
                window: { kind: "duration", ms: 1000, text: "1s", span },
                per: "session",
                span,
                trivia,
              },
              ...(prng.chance(0.3)
                ? [
                    {
                      kind: "budget" as const,
                      name: literal(prng.pick(["usd", "eur"])),
                      amount: typedExpr(prng, "number", 1),
                      max: {
                        kind: "number" as const,
                        value: 5 + index,
                        text: String(5 + index),
                        span,
                      },
                      span,
                      trivia,
                    },
                  ]
                : []),
            ],
      dangling: [],
      span,
      trivia,
    };
  });
  const fallback = prng.pick(["deny", "deny", "ask", "allow"] as const);
  return {
    items: [...rules, { kind: "default", effect: fallback, span, trivia }],
    dangling: [],
  };
}

export function anyCall(prng: Prng): CallContext {
  const value = (): Json =>
    prng.pick<() => Json>([
      () => prng.pick(STRINGS),
      () => prng.pick(STRINGS),
      () => prng.pick([0, 1, -2, 3.5, 7]),
      () => prng.chance(0.5),
      () => null,
      () => Array.from({ length: prng.int(4) }, () => prng.pick(STRINGS)),
      () => ["x", 3, "prod"],
    ])();
  const usual: Readonly<Record<string, () => Json>> = {
    s: () => prng.pick(STRINGS),
    t: () => prng.pick(STRINGS),
    n: () => prng.pick([0, 1, -2, 3.5, 7]),
    m: () => prng.pick([0, 1, -2, 3.5, 7]),
    b: () => prng.chance(0.5),
    l: () => Array.from({ length: prng.int(4) }, () => prng.pick(STRINGS)),
    o: () => (prng.chance(0.8) ? { s: value() } : {}),
  };
  const args: JsonObject = Object.fromEntries(
    Object.entries(usual)
      .filter(() => prng.chance(0.8))
      .map(([key, make]) => [key, prng.chance(0.75) ? make() : value()]),
  );
  return {
    server: "s",
    tool: prng.pick(STRINGS),
    toolEffect: "unknown",
    args,
    principal: "p",
    session: "s",
    taint: prng.pick(["trusted", "untrusted"]),
    now: 0,
    labels: prng.chance(0.7) ? { env: prng.pick(["prod", "dev"]) } : {},
  };
}
