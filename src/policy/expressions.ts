import type {
  AccessExpr,
  ArithOp,
  CompareOp,
  DurationLiteral,
  Expr,
  NumberLiteral,
  Segment,
  SizeLiteral,
  StringLiteral,
} from "./ast.ts";
import { Cursor } from "./cursor.ts";
import type { Token } from "./lexer.ts";
import type { Span } from "./source.ts";

// How deep an expression may nest. Every later pass recurses over the tree
// and relies on this bound.
export const MAX_DEPTH = 64;

export const RESERVED: ReadonlySet<string> = new Set([
  "policy",
  "include",
  "let",
  "rule",
  "default",
  "test",
  "when",
  "allow",
  "deny",
  "ask",
  "call",
  "expect",
  "and",
  "or",
  "not",
  "in",
  "within",
  "matches",
  "any",
  "all",
  "true",
  "false",
  "null",
]);
const COMPARE_WORDS = ["in", "within", "matches"];
const COMPARE_SIGNS = ["==", "!=", "<", "<=", ">", ">=", "~"];

export class ExpressionParser extends Cursor {
  protected string(what: string): StringLiteral {
    const token = this.need("string", what);
    return {
      kind: "string",
      value: String(token.value),
      raw: token.raw,
      span: token.span,
    };
  }

  protected name(what: string): Token {
    const token = this.token;
    if (token.kind === "word" && RESERVED.has(token.text)) {
      this.fail(token.span, "syntax", `${token.text} is a reserved word`);
    }
    return this.need(
      "word",
      what,
      undefined,
      token.kind === "string" ? "write it without quotes" : undefined,
    );
  }

  protected number(what: string): NumberLiteral {
    const { value, text, span } = this.need("number", what);
    return { kind: "number", value: Number(value), text, span };
  }

  protected duration(what: string): DurationLiteral {
    const { value, text, span } = this.need(
      "duration",
      what,
      undefined,
      this.at("number") ? "the unit goes right after the number" : undefined,
    );
    return { kind: "duration", ms: Number(value), text, span };
  }

  protected size(what: string): SizeLiteral {
    const { value, text, span } = this.need(
      "size",
      what,
      undefined,
      this.at("number") ? "the unit goes right after the number" : undefined,
    );
    return { kind: "size", bytes: Number(value), text, span };
  }

  // Expressions, loosest first: or, and, not, comparison, + -, * /, unary
  // minus, ??, access.

  protected nested<T>(span: Span, read: () => T): T {
    if (this.depth >= MAX_DEPTH) {
      this.fail(
        span,
        "too-deep",
        `nested more than ${MAX_DEPTH} levels`,
        "name a part of it with let",
      );
    }
    this.depth += 1;
    const value = read();
    this.depth -= 1;
    return value;
  }

  protected expr(): Expr {
    return this.nested(this.token.span, () =>
      this.#logic("or", () => this.#logic("and", () => this.#not())),
    );
  }

  #logic(op: "and" | "or", next: () => Expr): Expr {
    const { start } = this.token.span;
    const first = next();
    if (!this.at("word", op)) return first;
    const items = [first];
    while (this.take("word", op)) items.push(next());
    return { kind: "logic", op, items, span: this.from(start) };
  }

  #not(): Expr {
    const { span } = this.token;
    if (!this.take("word", "not")) return this.#compare();
    const value = this.nested(span, () => this.#not());
    return { kind: "not", value, span: this.from(span.start) };
  }

  #compareOp(): CompareOp | undefined {
    const token = this.token;
    if (this.at("punct", "=")) {
      this.error(
        token.span,
        "foreign-operator",
        "= does not compare",
        "write ==",
      );
      this.advance();
      return "==";
    }
    const known =
      (token.kind === "punct" && COMPARE_SIGNS.includes(token.text)) ||
      this.atWord(COMPARE_WORDS);
    return known ? (this.advance().text as CompareOp) : undefined;
  }

  #compare(): Expr {
    const { start } = this.token.span;
    const left = this.#sum();
    const at = this.token;
    const op = this.#compareOp();
    if (op === undefined) {
      if (
        this.at("word", "not") &&
        !at.first &&
        COMPARE_WORDS.includes(this.tokens[this.index + 1]?.text ?? "")
      ) {
        this.fail(
          at.span,
          "syntax",
          "not goes in front of the comparison",
          `write not x ${this.tokens[this.index + 1]?.text} y`,
        );
      }
      return left;
    }
    const right = this.#sum();
    let ignoreCase = false;
    if (this.at("word", "ignoring")) {
      const { span } = this.advance();
      this.word("case");
      if (op !== "within" && op !== "matches" && op !== "~") {
        this.error(
          span,
          "syntax",
          `${op} does not take ignoring case`,
          "compare lower(x) with a lower-case string",
        );
      }
      ignoreCase = true;
    }
    const again = this.token;
    if (this.#compareOp() !== undefined) {
      this.fail(
        again.span,
        "syntax",
        "a comparison has two sides",
        "join two comparisons with and",
      );
    }
    return {
      kind: "compare",
      op,
      left,
      right,
      ignoreCase,
      span: this.from(start),
    };
  }

  #sum(): Expr {
    return this.#arith(["+", "-"], () =>
      this.#arith(["*", "/"], () => this.#negate()),
    );
  }

  // Each operator puts the tree one level deeper on the left.
  #arith(signs: readonly string[], next: () => Expr): Expr {
    const { start } = this.token.span;
    let left = next();
    let levels = 0;
    while (this.token.kind === "punct" && signs.includes(this.token.text)) {
      const sign = this.advance();
      levels += 1;
      if (this.depth + levels > MAX_DEPTH) {
        this.fail(
          sign.span,
          "too-deep",
          `more than ${MAX_DEPTH} operators in a row`,
        );
      }
      const right = next();
      left = {
        kind: "arith",
        op: sign.text as ArithOp,
        left,
        right,
        span: this.from(start),
      };
    }
    return left;
  }

  #negate(): Expr {
    const { span } = this.token;
    if (!this.take("punct", "-")) return this.#fallback();
    const value = this.nested(span, () => this.#negate());
    return { kind: "negate", value, span: this.from(span.start) };
  }

  #fallback(): Expr {
    const { start } = this.token.span;
    const value = this.#postfix();
    if (!this.at("punct", "??")) return value;
    const { span } = this.advance();
    // To the right, so a ?? b ?? c tries each in turn.
    const otherwise = this.nested(span, () =>
      this.at("punct", "-") ? this.#negate() : this.#fallback(),
    );
    return { kind: "fallback", value, otherwise, span: this.from(start) };
  }

  #postfix(): Expr {
    const { start } = this.token.span;
    const base = this.#primary();
    const path: Segment[] = [];
    for (;;) {
      if (this.take("punct", ".")) {
        const field = this.need("word", "a field name");
        path.push({ kind: "field", name: field.text });
      } else if (this.at("punct", "[") && !this.token.first) {
        this.advance();
        const token = this.token;
        if (token.kind === "string") {
          this.advance();
          path.push({ kind: "field", name: String(token.value) });
        } else if (
          token.kind === "number" &&
          Number.isInteger(token.value) &&
          !token.text.includes(".")
        ) {
          this.advance();
          path.push({ kind: "index", index: Number(token.value) });
        } else {
          this.expected('an index such as 0, or a field such as "name"');
        }
        if (!this.take("punct", "]")) this.expected("]");
      } else {
        break;
      }
    }
    if (path.length === 0) return base;
    const span = this.from(start);
    // (a.b).c is a.b.c.
    const access: AccessExpr =
      base.kind === "access"
        ? { ...base, path: [...base.path, ...path], span }
        : { kind: "access", base, path, span };
    return access;
  }

  #primary(): Expr {
    const token = this.token;
    const { span } = token;
    switch (token.kind) {
      case "string":
        return this.string("a value");
      case "number":
        return this.number("a value");
      case "duration":
        return this.duration("a value");
      case "size":
        return this.size("a value");
      case "time":
        this.advance();
        return {
          kind: "time",
          ms: Number(token.value),
          text: token.text,
          span,
        };
      case "word":
        return this.#wordExpr(token);
      case "punct":
        if (token.text === "(") {
          this.advance();
          const inner = this.expr();
          if (!this.take("punct", ")")) this.expected(")");
          return { ...inner, span: this.from(span.start) };
        }
        if (token.text === "[") {
          this.advance();
          const items: Expr[] = [];
          while (!this.at("punct", "]")) {
            items.push(this.expr());
            if (!this.take("punct", ",")) break;
          }
          if (!this.take("punct", "]")) this.expected(", or ]");
          return { kind: "list", items, span: this.from(span.start) };
        }
        return this.expected("a value");
      default:
        return this.expected("a value");
    }
  }

  #wordExpr(token: Token): Expr {
    const { span, text } = token;
    if (text === "true" || text === "false") {
      this.advance();
      return { kind: "bool", value: text === "true", span };
    }
    if (text === "null") {
      this.advance();
      return { kind: "null", span };
    }
    if (text === "any" || text === "all") {
      this.advance();
      const form = `write ${text}(item in args.items, item == "x")`;
      this.need("punct", "(", "(", form);
      const variable = this.name("a name for the item");
      this.need("word", "in", "in", form);
      const list = this.expr();
      this.need("punct", ", and a condition", ",", form);
      const body = this.expr();
      if (!this.take("punct", ")")) this.expected(")");
      return {
        kind: "quantifier",
        op: text,
        variable: variable.text,
        list,
        body,
        span: this.from(span.start),
      };
    }
    if (RESERVED.has(text)) this.expected("a value");
    this.advance();
    if (!this.at("punct", "(") || this.token.first) {
      return { kind: "name", name: text, span };
    }
    this.advance();
    const args: Expr[] = [];
    while (!this.at("punct", ")")) {
      args.push(this.expr());
      if (!this.take("punct", ",")) break;
    }
    if (!this.take("punct", ")")) this.expected(", or )");
    return { kind: "call", name: text, args, span: this.from(span.start) };
  }
}
