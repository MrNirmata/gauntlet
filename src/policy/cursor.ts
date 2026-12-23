import type { Comment, Trivia } from "./ast.ts";
import { type CommentToken, lex, type Token, type TokenKind } from "./lexer.ts";
import type { Report, SourceFile, Span } from "./source.ts";

export const ITEM_WORDS: readonly string[] = [
  "policy",
  "include",
  "let",
  "rule",
  "default",
  "test",
];

// Thrown to leave a production, caught where the parser can go on. The
// error is already in the report.
export class Stop extends Error {}

// The parser's place in the tokens, how it goes on after an error, and which
// comment belongs to what.
export class Cursor {
  protected readonly source: SourceFile;
  protected readonly report: Report;
  protected readonly tokens: readonly Token[];
  protected readonly comments: readonly CommentToken[];
  protected index = 0;
  protected depth = 0;
  #comment = 0;
  #reportedAt = -1;

  constructor(source: SourceFile, report: Report) {
    this.source = source;
    this.report = report;
    const { tokens, comments } = lex(source, report);
    this.tokens = tokens;
    this.comments = comments;
  }

  // Tokens.

  protected get token(): Token {
    return this.tokens[this.index] as Token;
  }

  protected get previousEnd(): number {
    return this.tokens[this.index - 1]?.span.end ?? 0;
  }

  protected advance(): Token {
    const token = this.token;
    if (token.kind !== "end") this.index += 1;
    return token;
  }

  protected at(kind: TokenKind, text?: string): boolean {
    const token = this.token;
    return token.kind === kind && (text === undefined || token.text === text);
  }

  protected atWord(words: readonly string[]): boolean {
    return this.token.kind === "word" && words.includes(this.token.text);
  }

  protected take(kind: TokenKind, text?: string): Token | undefined {
    return this.at(kind, text) ? this.advance() : undefined;
  }

  protected need(
    kind: TokenKind,
    what: string,
    text?: string,
    hint?: string,
  ): Token {
    return this.take(kind, text) ?? this.expected(what, hint);
  }

  protected word(word: string): Token {
    return this.need("word", word, word);
  }

  protected expected(what: string, hint?: string): never {
    const token = this.token;
    const found =
      token.kind === "string" ? "a string" : token.text.slice(0, 40);
    this.fail(token.span, "syntax", `expected ${what}, found ${found}`, hint);
  }

  protected fail(
    span: Span,
    code: string,
    message: string,
    hint?: string,
  ): never {
    this.error(span, code, message, hint);
    throw new Stop();
  }

  // The second complaint about one place is about the parser, not the policy.
  protected error(
    span: Span,
    code: string,
    message: string,
    hint?: string,
  ): void {
    if (span.start === this.#reportedAt) return;
    this.#reportedAt = span.start;
    this.report.error(this.source, span, code, message, hint);
  }

  protected from(start: number): Span {
    return { start, end: Math.max(start, this.previousEnd) };
  }

  // Recovery.

  // A keyword at the start of a line opens an item, unless a colon after it
  // makes it a field of a call.
  protected get atItem(): boolean {
    const next = this.tokens[this.index + 1];
    return this.token.first && this.atWord(ITEM_WORDS) && next?.text !== ":";
  }

  protected skipToItem(before: number): void {
    if (this.index === before) this.advance();
    while (!this.at("end")) {
      if (this.atItem) return;
      this.advance();
    }
  }

  // Inside braces: to the next line that starts with one of these words, or
  // with anything when there are none, to the brace that closes the block, or
  // to the next item when that brace is missing.
  protected skipToClause(words?: readonly string[]): void {
    let open = 0;
    while (!this.at("end")) {
      const token = this.token;
      if (this.atItem) return;
      if (open === 0 && token.first && (!words || this.atWord(words))) return;
      if (this.at("punct", "{")) open += 1;
      if (this.at("punct", "}")) {
        if (open === 0) return;
        open -= 1;
      }
      this.advance();
    }
  }

  // Comments.

  protected blankBetween(from: number, to: number): boolean {
    return /\n[ \t\r]*\n/.test(this.source.text.slice(from, to));
  }

  protected leading(before: number): Comment[] {
    const found: Comment[] = [];
    for (;;) {
      const next = this.comments[this.#comment];
      if (next === undefined || next.span.start >= before) return found;
      const previous = Math.max(
        this.comments[this.#comment - 1]?.span.end ?? 0,
        this.tokenEndBefore(next.span.start),
      );
      found.push({
        text: next.text,
        blankBefore: this.blankBetween(previous, next.span.start),
      });
      this.#comment += 1;
    }
  }

  protected tokenEndBefore(offset: number): number {
    let at = Math.min(this.index, this.tokens.length - 1);
    while (at >= 0 && (this.tokens[at] as Token).span.start >= offset) at -= 1;
    return at < 0 ? 0 : (this.tokens[at] as Token).span.end;
  }

  // Reads one line-shaped production. A comment in the middle of it has no
  // place of its own in the tree and moves in front.
  protected line<T extends object>(
    read: () => T,
  ): T & { readonly span: Span; readonly trivia: Trivia } {
    const { start } = this.token.span;
    const ahead = this.leading(start);
    const blankBefore = this.blankBetween(
      Math.max(
        this.comments[this.#comment - 1]?.span.end ?? 0,
        this.previousEnd,
      ),
      start,
    );
    const value = read();
    const span = this.from(start);
    const inside = this.leading(span.end).map(({ text }) => ({
      text,
      blankBefore: false,
    }));
    const next = this.comments[this.#comment];
    let trailing: string | undefined;
    if (
      next !== undefined &&
      !next.own &&
      next.span.start < this.token.span.start &&
      !this.source.text.slice(span.end, next.span.start).includes("\n")
    ) {
      trailing = next.text;
      this.#comment += 1;
    }
    const trivia: Trivia = {
      leading: [...ahead, ...inside],
      blankBefore,
      ...(trailing === undefined ? {} : { trailing }),
    };
    return { ...value, span, trivia };
  }
}
