import type { Span } from "./source.ts";
import type { Effect, RateLimit } from "./types.ts";

export type Segment =
  | { readonly kind: "field"; readonly name: string }
  | { readonly kind: "index"; readonly index: number };

export type CompareOp =
  | "=="
  | "!="
  | "<"
  | "<="
  | ">"
  | ">="
  | "in"
  | "within"
  | "matches"
  | "~";

export type ArithOp = "+" | "-" | "*" | "/";

type At = { readonly span: Span };

// A literal keeps the text it was written with, so the formatter does not
// turn 90s into 1.5m.
export type NumberLiteral = At & {
  readonly kind: "number";
  readonly value: number;
  readonly text: string;
};
export type DurationLiteral = At & {
  readonly kind: "duration";
  readonly ms: number;
  readonly text: string;
};
export type SizeLiteral = At & {
  readonly kind: "size";
  readonly bytes: number;
  readonly text: string;
};
export type StringLiteral = At & {
  readonly kind: "string";
  readonly value: string;
  // Written with single quotes, where a backslash is a backslash.
  readonly raw: boolean;
};

export type AccessExpr = At & {
  readonly kind: "access";
  readonly base: Expr;
  readonly path: readonly Segment[];
};
export type CompareExpr = At & {
  readonly kind: "compare";
  readonly op: CompareOp;
  readonly left: Expr;
  readonly right: Expr;
  // Only for within, matches, and ~.
  readonly ignoreCase: boolean;
};
export type CallExpr = At & {
  readonly kind: "call";
  readonly name: string;
  readonly args: readonly Expr[];
};
export type QuantifierExpr = At & {
  readonly kind: "quantifier";
  readonly op: "any" | "all";
  readonly variable: string;
  readonly list: Expr;
  readonly body: Expr;
};

export type Expr =
  | StringLiteral
  | NumberLiteral
  | DurationLiteral
  | SizeLiteral
  // A time of day, in milliseconds since midnight UTC.
  | (At & { readonly kind: "time"; readonly ms: number; readonly text: string })
  | (At & { readonly kind: "bool"; readonly value: boolean })
  | (At & { readonly kind: "null" })
  | (At & { readonly kind: "list"; readonly items: readonly Expr[] })
  | (At & { readonly kind: "name"; readonly name: string })
  | AccessExpr
  | CallExpr
  | QuantifierExpr
  | (At & { readonly kind: "not"; readonly value: Expr })
  | (At & { readonly kind: "negate"; readonly value: Expr })
  // n-ary, so a condition with a thousand parts is wide and not deep.
  | (At & {
      readonly kind: "logic";
      readonly op: "and" | "or";
      readonly items: readonly Expr[];
    })
  | CompareExpr
  | (At & {
      readonly kind: "arith";
      readonly op: ArithOp;
      readonly left: Expr;
      readonly right: Expr;
    })
  | (At & {
      readonly kind: "fallback";
      readonly value: Expr;
      readonly otherwise: Expr;
    });

// Comments belong to the line-shaped thing after them, or before them on the
// same line.
export type Comment = {
  readonly text: string;
  readonly blankBefore: boolean;
};
export type Trivia = {
  readonly leading: readonly Comment[];
  readonly blankBefore: boolean;
  readonly trailing?: string;
};

type Line = At & { readonly trivia: Trivia };

export type ObligationNode = Line &
  (
    | {
        readonly kind: "limit";
        readonly count: NumberLiteral;
        readonly window: DurationLiteral;
        readonly per: RateLimit["per"];
      }
    | {
        readonly kind: "budget";
        readonly name: StringLiteral;
        readonly amount: Expr;
        readonly max: NumberLiteral;
      }
    | {
        readonly kind: "redact";
        readonly patterns: readonly StringLiteral[];
      }
    | { readonly kind: "max-result"; readonly size: SizeLiteral }
    | { readonly kind: "timeout"; readonly after: DurationLiteral }
    | { readonly kind: "log"; readonly level: "info" | "warn" }
  );

export type RuleItem = Line & {
  readonly kind: "rule";
  readonly name: string;
  readonly nameSpan: Span;
  readonly when?: Line & { readonly condition: Expr };
  readonly effect: Line & {
    readonly effect: Effect;
    readonly reason?: StringLiteral;
  };
  readonly obligations: readonly ObligationNode[];
  // Comments between the last line and the closing brace.
  readonly dangling: readonly Comment[];
};

export type LetItem = Line & {
  readonly kind: "let";
  readonly name: string;
  readonly nameSpan: Span;
  readonly value: Expr;
};

// The JSON a test hands to the policy.
export type Data = At &
  (
    | StringLiteral
    | NumberLiteral
    | { readonly kind: "bool"; readonly value: boolean }
    | { readonly kind: "null" }
    | { readonly kind: "items"; readonly items: readonly Data[] }
    | { readonly kind: "fields"; readonly fields: readonly DataField[] }
  );
export type DataField = At & { readonly name: string; readonly value: Data };

export type CallFieldNode = Line & {
  readonly name: string;
  readonly value: Data;
};

export type TestItem = Line & {
  readonly kind: "test";
  readonly name: string;
  readonly call: Line & {
    readonly fields: readonly CallFieldNode[];
    readonly dangling: readonly Comment[];
  };
  readonly expect: Line & {
    readonly effect: Effect;
    // A rule name, or "default".
    readonly by?: { readonly name: string; readonly span: Span };
  };
  readonly dangling: readonly Comment[];
};

export type PolicyItem = Line & {
  readonly kind: "policy";
  readonly name: StringLiteral;
};
export type IncludeItem = Line & {
  readonly kind: "include";
  readonly path: StringLiteral;
};
export type DefaultItem = Line & {
  readonly kind: "default";
  readonly effect: Effect;
  readonly reason?: StringLiteral;
};

export type Item =
  | PolicyItem
  | IncludeItem
  | LetItem
  | RuleItem
  | DefaultItem
  | TestItem;

export type PolicyFile = {
  readonly items: readonly Item[];
  readonly dangling: readonly Comment[];
};

export function childrenOf(expr: Expr): readonly Expr[] {
  switch (expr.kind) {
    case "list":
    case "logic":
      return expr.items;
    case "access":
      return [expr.base];
    case "call":
      return expr.args;
    case "quantifier":
      return [expr.list, expr.body];
    case "not":
    case "negate":
      return [expr.value];
    case "compare":
    case "arith":
      return [expr.left, expr.right];
    case "fallback":
      return [expr.value, expr.otherwise];
    default:
      return [];
  }
}
