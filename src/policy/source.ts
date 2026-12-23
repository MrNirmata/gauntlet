import { printable } from "../text.ts";
import type { Diagnostic, SourcePosition } from "./types.ts";

// Offsets in UTF-16 units, end not included.
export type Span = { readonly start: number; readonly end: number };

export type SourceFile = { readonly id: string; readonly text: string };

export type PolicyDiagnostic = Diagnostic & {
  readonly file: string;
  // The source line and a line with a caret under the place.
  readonly excerpt: string;
};

export const MAX_DIAGNOSTICS = 100;
const EXCERPT_CHARS = 100;

export class Report {
  readonly #found: PolicyDiagnostic[] = [];
  #errors = 0;

  get errors(): number {
    return this.#errors;
  }

  // Nothing more will be kept, so nobody has to think of a hint.
  get full(): boolean {
    return this.#found.length >= MAX_DIAGNOSTICS;
  }

  // In the order of the text, whichever pass found them.
  get diagnostics(): readonly PolicyDiagnostic[] {
    const order = new Map<string, number>();
    for (const item of this.#found) {
      if (!order.has(item.file)) order.set(item.file, order.size);
    }
    return [...this.#found].sort(
      (a, b) =>
        (order.get(a.file) ?? 0) - (order.get(b.file) ?? 0) ||
        a.position.line - b.position.line ||
        a.position.column - b.position.column,
    );
  }

  error(
    file: SourceFile,
    span: Span,
    code: string,
    message: string,
    hint?: string,
  ): void {
    this.#errors += 1;
    this.#add("error", file, span, code, message, hint);
  }

  warn(
    file: SourceFile,
    span: Span,
    code: string,
    message: string,
    hint?: string,
  ): void {
    this.#add("warning", file, span, code, message, hint);
  }

  #add(
    severity: "error" | "warning",
    file: SourceFile,
    span: Span,
    code: string,
    message: string,
    hint: string | undefined,
  ): void {
    if (this.full) return;
    this.#found.push({
      severity,
      code,
      message,
      position: positionAt(file.text, span.start),
      ...(hint === undefined ? {} : { hint }),
      file: file.id,
      excerpt: excerptOf(file.text, span),
    });
  }
}

export function positionAt(text: string, offset: number): SourcePosition {
  let line = 1;
  let start = 0;
  for (;;) {
    const next = text.indexOf("\n", start);
    if (next === -1 || next >= offset) break;
    line += 1;
    start = next + 1;
  }
  return { line, column: [...text.slice(start, offset)].length + 1 };
}

function excerptOf(text: string, span: Span): string {
  const at = Math.min(span.start, text.length);
  const start = at === 0 ? 0 : text.lastIndexOf("\n", at - 1) + 1;
  const newline = text.indexOf("\n", at);
  const end = newline === -1 ? text.length : newline;
  const { line } = positionAt(text, at);
  // A long line is shown around the caret.
  const from = Math.max(start, at - EXCERPT_CHARS / 2);
  const show = (from: number, to: number): string =>
    printable(text.slice(from, to).replaceAll("\t", " ").replace(/\r$/, ""));
  const before = `${from > start ? "..." : ""}${show(from, at)}`;
  const stop = Math.min(end, Math.max(at, from + EXCERPT_CHARS));
  const after = `${show(at, stop)}${stop < end ? "..." : ""}`;
  const marked = show(at, Math.max(at, Math.min(span.end, stop))).length;
  const number = String(line);
  return [
    `${number} | ${before}${after}`,
    `${" ".repeat(number.length)} | ${" ".repeat(before.length)}${"^".repeat(Math.max(1, marked))}`,
  ].join("\n");
}

export function formatDiagnostic(item: PolicyDiagnostic): string {
  const { line, column } = item.position;
  const lines = [
    `${printable(item.file)}:${line}:${column}: ${item.severity}: ${printable(item.message)} [${item.code}]`,
    ...item.excerpt.split("\n").map((text) => `  ${text}`),
  ];
  if (item.hint !== undefined) lines.push(`  hint: ${printable(item.hint)}`);
  return `${lines.join("\n")}\n`;
}

const MAX_GUESS_CHARS = 64;

// The candidate closest to what was written, when one is close enough that a
// typing mistake explains the difference.
export function nearest(
  word: string,
  candidates: Iterable<string>,
): string | undefined {
  if (word.length > MAX_GUESS_CHARS) return undefined;
  const allowed = Math.max(1, Math.floor(word.length / 3));
  let best: string | undefined;
  let bestDistance = allowed + 1;
  for (const candidate of candidates) {
    if (Math.abs(candidate.length - word.length) > allowed) continue;
    const distance = editDistance(word.toLowerCase(), candidate.toLowerCase());
    // Two letters are never a misspelling of two other letters.
    if (distance >= Math.max(word.length, candidate.length)) continue;
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

export function didYouMean(
  word: string,
  candidates: Iterable<string>,
): string | undefined {
  const found = nearest(word, candidates);
  return found === undefined ? undefined : `did you mean ${found}?`;
}

// Optimal string alignment: a swap of two neighbours is one edit.
function editDistance(a: string, b: string): number {
  let older: number[] = [];
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let row = 1; row <= a.length; row += 1) {
    const current = [row];
    for (let column = 1; column <= b.length; column += 1) {
      const same = a[row - 1] === b[column - 1];
      let cost = Math.min(
        (previous[column] as number) + 1,
        (current[column - 1] as number) + 1,
        (previous[column - 1] as number) + (same ? 0 : 1),
      );
      if (
        row > 1 &&
        column > 1 &&
        a[row - 1] === b[column - 2] &&
        a[row - 2] === b[column - 1]
      ) {
        cost = Math.min(cost, (older[column - 2] as number) + 1);
      }
      current.push(cost);
    }
    older = previous;
    previous = current;
  }
  return previous[b.length] as number;
}
