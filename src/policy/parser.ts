import type {
  CallFieldNode,
  Comment,
  Data,
  DataField,
  Item,
  ObligationNode,
  PolicyFile,
  RuleItem,
  StringLiteral,
  TestItem,
  Trivia,
} from "./ast.ts";
import { ITEM_WORDS, Stop } from "./cursor.ts";
import { ExpressionParser } from "./expressions.ts";
import { MAX_SOURCE_CHARS } from "./lexer.ts";
import {
  didYouMean,
  type Report,
  type SourceFile,
  type Span,
} from "./source.ts";
import type { Effect } from "./types.ts";

const EFFECTS = ["allow", "deny", "ask"];
const OBLIGATIONS = [
  "limit",
  "budget",
  "redact",
  "max-result",
  "timeout",
  "log",
];
const CLAUSES = ["when", ...EFFECTS, ...OBLIGATIONS];
const SCOPES = ["session", "principal", "tool", "global"] as const;

export type Parsed = {
  readonly file: PolicyFile;
  // Names whose definition did not parse. Using one is not a second error.
  readonly broken: ReadonlySet<string>;
};
export function parse(source: SourceFile, report: Report): Parsed {
  if (source.text.length > MAX_SOURCE_CHARS) {
    report.error(
      source,
      { start: 0, end: 0 },
      "too-large",
      `a policy file has at most ${MAX_SOURCE_CHARS} characters`,
    );
    return { file: { items: [], dangling: [] }, broken: new Set() };
  }
  return new Parser(source, report).file();
}
class Parser extends ExpressionParser {
  readonly #broken = new Set<string>();

  file(): Parsed {
    const items: Item[] = [];
    while (!this.at("end")) {
      const before = this.index;
      try {
        items.push(this.#item());
      } catch (error) {
        if (!(error instanceof Stop)) throw error;
        this.depth = 0;
        this.skipToItem(before);
      }
    }
    const dangling = this.leading(this.source.text.length + 1);
    return { file: { items, dangling }, broken: this.#broken };
  }

  // Items.

  #item(): Item {
    const token = this.token;
    if (token.kind !== "word" || !ITEM_WORDS.includes(token.text)) {
      const hint =
        token.kind === "word"
          ? CLAUSES.includes(token.text)
            ? `${token.text} belongs inside a rule`
            : didYouMean(token.text, ITEM_WORDS)
          : undefined;
      this.expected("policy, include, let, rule, default, or test", hint);
    }
    switch (token.text) {
      case "policy":
        return this.line(() => {
          this.advance();
          return { kind: "policy", name: this.string("the policy's name") };
        });
      case "include":
        return this.line(() => {
          this.advance();
          return { kind: "include", path: this.string("a file name") };
        });
      case "let":
        return this.line(() => this.#let());
      case "default":
        return this.line(() => {
          this.advance();
          const { effect, reason } = this.#effect();
          return {
            kind: "default",
            effect,
            ...(reason === undefined ? {} : { reason }),
          };
        });
      case "rule":
        return this.line(() => this.#rule());
      default:
        return this.line(() => this.#test());
    }
  }

  #let() {
    this.advance();
    const name = this.name("a name");
    try {
      if (!this.take("punct", "=")) this.expected("=");
      const value = this.expr();
      if (!this.at("end") && !this.atWord(ITEM_WORDS)) {
        this.expected("an operator or the next item");
      }
      return {
        kind: "let" as const,
        name: name.text,
        nameSpan: name.span,
        value,
      };
    } catch (error) {
      if (error instanceof Stop) this.#broken.add(name.text);
      throw error;
    }
  }

  #effect(): { effect: Effect; reason?: StringLiteral } {
    const token = this.token;
    if (!this.atWord(EFFECTS)) {
      this.expected(
        "allow, deny, or ask",
        token.kind === "word" ? didYouMean(token.text, EFFECTS) : undefined,
      );
    }
    const effect = this.advance().text as Effect;
    return this.at("string")
      ? { effect, reason: this.string("a reason") }
      : { effect };
  }

  #rule() {
    this.advance();
    const name = this.name("a rule name");
    this.#openBlock();
    let when: RuleItem["when"];
    let effect: RuleItem["effect"] | undefined;
    const obligations: ObligationNode[] = [];
    let failed = false;
    while (!this.at("punct", "}") && !this.#blockIsOpenEnded()) {
      const token = this.token;
      try {
        if (this.at("word", "when")) {
          if (when) {
            this.error(
              token.span,
              "syntax",
              "the rule already has a when",
              "join the two conditions with and",
            );
          } else if (effect) {
            this.error(token.span, "syntax", "when comes before the effect");
          }
          const clause = this.line(() => {
            this.advance();
            return { condition: this.expr() };
          });
          when ??= clause;
        } else if (this.atWord(EFFECTS)) {
          if (effect) {
            this.error(
              token.span,
              "syntax",
              "the rule already has an effect",
              "write a second rule",
            );
          }
          const clause = this.line(() => this.#effect());
          effect ??= clause;
        } else if (this.atWord(OBLIGATIONS)) {
          if (!effect) {
            this.error(
              token.span,
              "syntax",
              `${token.text} comes after the effect`,
            );
          }
          obligations.push(this.line(() => this.#obligation()));
        } else {
          this.expected(
            effect
              ? "limit, budget, redact, or }"
              : "when, allow, deny, or ask",
            token.kind === "word" ? didYouMean(token.text, CLAUSES) : undefined,
          );
        }
      } catch (error) {
        if (!(error instanceof Stop)) throw error;
        failed = true;
        this.depth = 0;
        this.skipToClause(CLAUSES);
      }
    }
    const dangling = this.#closeBlock(`rule ${name.text}`, name.span);
    if (!effect) {
      if (!failed) {
        this.error(
          name.span,
          "no-effect",
          `rule ${name.text} has no effect`,
          "add allow, ask, or deny",
        );
      }
      // The policy will not load. The condition is still worth checking.
      const trivia: Trivia = { leading: [], blankBefore: false };
      effect = { effect: "ask", span: name.span, trivia };
    }
    return {
      kind: "rule" as const,
      name: name.text,
      nameSpan: name.span,
      ...(when === undefined ? {} : { when }),
      effect,
      obligations,
      dangling,
    };
  }

  #openBlock(): void {
    if (!this.take("punct", "{")) this.expected("{");
  }

  #blockIsOpenEnded(): boolean {
    return this.at("end") || this.atItem;
  }

  #closeBlock(what: string, span: Span): Comment[] {
    const dangling = this.leading(this.token.span.start);
    if (!this.take("punct", "}")) {
      this.error(span, "syntax", `${what} is never closed`, "add }");
    }
    return dangling;
  }

  #obligation() {
    const { text } = this.advance();
    switch (text) {
      case "limit": {
        const count = this.number("how many calls, such as 20");
        this.word("per");
        const window = this.duration("a duration, such as 1m");
        this.word("by");
        const scope = this.need("word", SCOPES.join(", "));
        const per = SCOPES.find((item) => item === scope.text);
        if (per === undefined) {
          this.fail(
            scope.span,
            "syntax",
            `a limit is by ${SCOPES.join(", ")}`,
            didYouMean(scope.text, SCOPES),
          );
        }
        return { kind: "limit" as const, count, window, per };
      }
      case "budget": {
        const name = this.string("the budget's name");
        const amount = this.expr();
        this.word("max");
        return {
          kind: "budget" as const,
          name,
          amount,
          max: this.number("a number"),
        };
      }
      case "redact": {
        const patterns = [this.string("a regular expression")];
        while (this.take("punct", ",")) {
          patterns.push(this.string("a regular expression"));
        }
        return { kind: "redact" as const, patterns };
      }
      case "max-result":
        return {
          kind: "max-result" as const,
          size: this.size("a size, such as 64KB"),
        };
      case "timeout":
        return {
          kind: "timeout" as const,
          after: this.duration("a duration, such as 30s"),
        };
      default: {
        const level = this.need("word", "info or warn");
        if (level.text !== "info" && level.text !== "warn") {
          this.fail(
            level.span,
            "syntax",
            "log is info or warn",
            didYouMean(level.text, ["info", "warn"]),
          );
        }
        return { kind: "log" as const, level: level.text as "info" | "warn" };
      }
    }
  }

  // Tests.

  #test() {
    const keyword = this.advance();
    const name = this.string("the test's name");
    this.#openBlock();
    let call: TestItem["call"] | undefined;
    let expect: TestItem["expect"] | undefined;
    let failed = false;
    while (!this.at("punct", "}") && !this.#blockIsOpenEnded()) {
      const { span } = this.token;
      try {
        if (this.at("word", "call")) {
          if (call) this.error(span, "syntax", "the test already has a call");
          const read = this.line(() => this.#call());
          call ??= read;
        } else if (this.at("word", "expect")) {
          if (expect) {
            this.error(span, "syntax", "the test already has an expect");
          }
          const read = this.line(() => this.#expect());
          expect ??= read;
        } else {
          this.expected("call or expect");
        }
      } catch (error) {
        if (!(error instanceof Stop)) throw error;
        failed = true;
        this.depth = 0;
        this.skipToClause(["call", "expect"]);
      }
    }
    const dangling = this.#closeBlock("the test", keyword.span);
    if (!call || !expect) {
      if (!failed) {
        this.error(
          name.span,
          "syntax",
          `the test has no ${call ? "expect" : "call"}`,
        );
      }
      throw new Stop();
    }
    return { kind: "test" as const, name: name.value, call, expect, dangling };
  }

  #call() {
    const { span } = this.advance();
    this.#openBlock();
    const fields: CallFieldNode[] = [];
    while (!this.at("punct", "}") && !this.#blockIsOpenEnded()) {
      const before = this.index;
      try {
        fields.push(
          this.line(() => {
            const field = this.#field();
            this.take("punct", ",");
            return field;
          }),
        );
      } catch (error) {
        if (!(error instanceof Stop)) throw error;
        this.depth = 0;
        if (this.index === before) this.advance();
        this.skipToClause();
      }
    }
    return { fields, dangling: this.#closeBlock("the call", span) };
  }

  #field(): { name: string; value: Data } {
    const key = this.take("string") ?? this.need("word", "a field name");
    if (!this.take("punct", ":")) this.expected(":");
    return { name: String(key.value), value: this.#data() };
  }

  #data(): Data {
    const token = this.token;
    const { start } = token.span;
    return this.nested(token.span, (): Data => {
      if (this.at("string")) return this.string("a value");
      if (this.at("number")) return this.number("a value");
      if (this.take("punct", "-")) {
        const number = this.number("a number");
        return {
          ...number,
          value: -number.value,
          text: `-${number.text}`,
          span: this.from(start),
        };
      }
      if (this.take("word", "true")) {
        return { kind: "bool", value: true, span: token.span };
      }
      if (this.take("word", "false")) {
        return { kind: "bool", value: false, span: token.span };
      }
      if (this.take("word", "null")) return { kind: "null", span: token.span };
      if (this.take("punct", "[")) {
        const items: Data[] = [];
        while (!this.at("punct", "]")) {
          items.push(this.#data());
          if (!this.take("punct", ",")) break;
        }
        if (!this.take("punct", "]")) this.expected(", or ]");
        return { kind: "items", items, span: this.from(start) };
      }
      if (this.take("punct", "{")) {
        const fields: DataField[] = [];
        const names = new Set<string>();
        while (!this.at("punct", "}")) {
          const at = this.token.span;
          const field = this.#field();
          if (names.has(field.name)) {
            this.error(at, "duplicate", `${field.name} is there twice`);
          }
          names.add(field.name);
          fields.push({ ...field, span: this.from(at.start) });
          if (!this.take("punct", ",") && !this.token.first) break;
        }
        if (!this.take("punct", "}")) this.expected(", or }");
        return { kind: "fields", fields, span: this.from(start) };
      }
      return this.expected("a JSON value");
    });
  }

  #expect() {
    this.advance();
    const token = this.token;
    if (!this.atWord(EFFECTS)) {
      this.expected(
        "allow, deny, or ask",
        token.kind === "word" ? didYouMean(token.text, EFFECTS) : undefined,
      );
    }
    const effect = this.advance().text as Effect;
    if (!this.take("word", "by")) return { effect };
    const name = this.at("word", "default")
      ? this.advance()
      : this.name("a rule name or default");
    return { effect, by: { name: name.text, span: name.span } };
  }
}
