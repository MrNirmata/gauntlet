import {
  didYouMean,
  type Report,
  type SourceFile,
  type Span,
} from "./source.ts";

export type TokenKind =
  | "word"
  | "string"
  | "number"
  | "duration"
  | "size"
  | "time"
  | "punct"
  | "end";

export type Token = {
  readonly kind: TokenKind;
  // As written. For a string, use value.
  readonly text: string;
  // string: the text it stands for. The rest: a number in base units.
  readonly value: string | number;
  readonly raw: boolean;
  readonly span: Span;
  // The first token on its line. Recovery trusts a keyword there.
  readonly first: boolean;
};

export type CommentToken = {
  readonly text: string;
  readonly span: Span;
  // Nothing but white space in front of it on its line.
  readonly own: boolean;
};

export type Lexed = {
  readonly tokens: readonly Token[];
  readonly comments: readonly CommentToken[];
};

export const DURATION_UNITS: ReadonlyMap<string, number> = new Map([
  ["ms", 1],
  ["s", 1000],
  ["m", 60_000],
  ["h", 3_600_000],
  ["d", 86_400_000],
]);

export const SIZE_UNITS: ReadonlyMap<string, number> = new Map([
  ["B", 1],
  ["KB", 1000],
  ["MB", 1_000_000],
  ["GB", 1_000_000_000],
  ["KiB", 1024],
  ["MiB", 1024 ** 2],
  ["GiB", 1024 ** 3],
]);

const PUNCT2 = ["==", "!=", "<=", ">=", "??"];
const PUNCT1 = "{}()[],:.<>~+-*/=";

// What other languages write, and the token meant by it. The parser gets the
// token meant, so one habit is one error and not a page of them.
const FOREIGN: ReadonlyMap<string, { kind: "word" | "punct"; text: string }> =
  new Map([
    ["&&", { kind: "word", text: "and" }],
    ["||", { kind: "word", text: "or" }],
    ["=~", { kind: "punct", text: "~" }],
  ]);

const WORD = /[A-Za-z_][A-Za-z0-9_]*(?:-[A-Za-z0-9_]+)*/y;
const NUMBER = /\d+(?:\.\d+)?/y;
const UNIT = /[A-Za-z]+/y;
const TIME = /\d+:\d+/y;
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u;

export const MAX_SOURCE_CHARS = 1_048_576;

export function lex(file: SourceFile, report: Report): Lexed {
  const { text } = file;
  const tokens: Token[] = [];
  const comments: CommentToken[] = [];
  let index = 0;
  let fresh = true;

  const push = (
    kind: TokenKind,
    start: number,
    value: string | number,
    as?: string,
    raw = false,
  ): void => {
    tokens.push({
      kind,
      text: as ?? text.slice(start, index),
      value,
      raw,
      span: { start, end: index },
      first: fresh,
    });
    fresh = false;
  };

  const match = (pattern: RegExp): string | undefined => {
    pattern.lastIndex = index;
    return pattern.exec(text)?.[0];
  };

  const readNumber = (start: number): void => {
    const time = match(TIME);
    if (time !== undefined) {
      index += time.length;
      const [hours, minutes] = time.split(":") as [string, string];
      const valid =
        hours.length === 2 &&
        minutes.length === 2 &&
        Number(hours) < 24 &&
        Number(minutes) < 60;
      if (!valid) {
        report.error(
          file,
          { start, end: index },
          "bad-time",
          `${time} is not a time of day`,
          "write two digits each, from 00:00 to 23:59",
        );
      }
      push(
        "time",
        start,
        valid ? (Number(hours) * 60 + Number(minutes)) * 60_000 : 0,
      );
      return;
    }
    const digits = match(NUMBER) as string;
    index += digits.length;
    const value = Number(digits);
    if (/^0\d/.test(digits)) {
      report.error(
        file,
        { start, end: index },
        "bad-number",
        `${digits} starts with a zero`,
      );
    } else if (value > Number.MAX_SAFE_INTEGER) {
      report.error(
        file,
        { start, end: index },
        "bad-number",
        "the number is too large to hold exactly",
      );
    }
    const unit = match(UNIT);
    if (unit === undefined) {
      push("number", start, value);
      return;
    }
    const unitStart = index;
    index += unit.length;
    const duration = DURATION_UNITS.get(unit);
    const size = SIZE_UNITS.get(unit);
    const scale = duration ?? size;
    const kind = size === undefined ? "duration" : "size";
    if (scale === undefined) {
      const units = [...DURATION_UNITS.keys(), ...SIZE_UNITS.keys()];
      report.error(
        file,
        { start: unitStart, end: index },
        "bad-unit",
        `${unit} is not a unit`,
        didYouMean(unit, units) ?? `the units are ${units.join(", ")}`,
      );
      push(/b$/i.test(unit) ? "size" : "duration", start, value);
      return;
    }
    // 0.1 * 1000 is not quite 100, and rounding hides a real fraction.
    const total = value * scale;
    const whole = Math.round(total);
    if (Math.abs(total - whole) > 1e-6 || !Number.isSafeInteger(whole)) {
      report.error(
        file,
        { start, end: index },
        "bad-number",
        `${text.slice(start, index)} is not a whole number of ${kind === "size" ? "bytes" : "milliseconds"}`,
      );
    }
    push(kind, start, whole);
  };

  const readString = (start: number, quote: string): void => {
    let value = "";
    index += 1;
    for (;;) {
      const char = text[index];
      if (char === undefined || char === "\n") {
        report.error(
          file,
          { start, end: index },
          "open-string",
          "the string does not end on its line",
          `close it with ${quote}`,
        );
        break;
      }
      if (char === quote) {
        index += 1;
        break;
      }
      if (char === "\\" && quote === '"') {
        value += readEscape();
        continue;
      }
      const point = String.fromCodePoint(text.codePointAt(index) as number);
      if (INVISIBLE.test(point)) {
        report.error(
          file,
          { start: index, end: index + point.length },
          "invisible-character",
          `the string holds ${codeName(point)}, which does not show`,
          `write \\u{${(point.codePointAt(0) as number).toString(16)}} between double quotes`,
        );
      }
      value += point;
      index += point.length;
    }
    push("string", start, value, undefined, quote === "'");
  };

  const readEscape = (): string => {
    const start = index;
    const next = text[index + 1];
    const simple = next === undefined ? undefined : ESCAPES.get(next);
    if (simple !== undefined) {
      index += 2;
      return simple;
    }
    if (next === "u" && text[index + 2] === "{") {
      const close = text.indexOf("}", index);
      const hex = text.slice(index + 3, close);
      if (close !== -1 && /^[0-9a-fA-F]{1,6}$/.test(hex)) {
        const code = Number.parseInt(hex, 16);
        if (code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) {
          index = close + 1;
          return String.fromCodePoint(code);
        }
      }
    }
    index += next === undefined || next === "\n" ? 1 : 2;
    report.error(
      file,
      { start, end: index },
      "bad-escape",
      `${text.slice(start, index)} is not an escape`,
      'the escapes are \\\\ \\" \\n \\r \\t \\u{...}; between single quotes a backslash is itself',
    );
    return "";
  };

  while (index < text.length) {
    const start = index;
    const char = text[index] as string;
    if (char === "\n") {
      fresh = true;
      index += 1;
    } else if (char === " " || char === "\t" || char === "\r") {
      index += 1;
    } else if (char === "#") {
      const newline = text.indexOf("\n", index);
      index = newline === -1 ? text.length : newline;
      const body = text.slice(start, index).trimEnd();
      // A comment that reorders the line it is on hides what the line says.
      const hidden = /[\p{Cf}\p{Zl}\p{Zp}\p{Cs}]|[^\P{Cc}\t]/u.exec(body);
      if (hidden) {
        report.error(
          file,
          { start: start + hidden.index, end: start + hidden.index + 1 },
          "invisible-character",
          `the comment holds ${codeName(hidden[0])}, which does not show`,
        );
      }
      comments.push({ text: body, span: { start, end: index }, own: fresh });
    } else if (char === '"' || char === "'") {
      readString(start, char);
    } else if (char >= "0" && char <= "9") {
      readNumber(start);
    } else if (/[A-Za-z_]/.test(char)) {
      const word = match(WORD) as string;
      index += word.length;
      push("word", start, word);
    } else {
      const two = text.slice(index, index + 2);
      const foreign = FOREIGN.get(two);
      if (foreign) {
        index += 2;
        report.error(
          file,
          { start, end: index },
          "foreign-operator",
          `${two} is not an operator here`,
          `write ${foreign.text}`,
        );
        push(foreign.kind, start, foreign.text, foreign.text);
      } else if (two === "//") {
        const newline = text.indexOf("\n", index);
        index = newline === -1 ? text.length : newline;
        report.error(
          file,
          { start, end: start + 2 },
          "foreign-operator",
          "a comment starts with #",
        );
      } else if (PUNCT2.includes(two)) {
        index += 2;
        push("punct", start, two);
      } else if (char === "!") {
        index += 1;
        report.error(
          file,
          { start, end: index },
          "foreign-operator",
          "! is not an operator here",
          "write not",
        );
        push("word", start, "not", "not");
      } else if (PUNCT1.includes(char)) {
        index += 1;
        push("punct", start, char);
      } else {
        const point = String.fromCodePoint(text.codePointAt(index) as number);
        index += point.length;
        // One report for a run of them.
        while (index < text.length && text.charCodeAt(index) > 0x7f) index += 1;
        report.error(
          file,
          { start, end: index },
          "bad-character",
          `${INVISIBLE.test(point) ? codeName(point) : point} has no meaning here`,
          /[\u2018-\u201f]/.test(point)
            ? "a string takes straight quotes"
            : undefined,
        );
      }
    }
  }
  index = text.length;
  push("end", index, "", "the end of the file");
  return { tokens, comments };
}

const ESCAPES: ReadonlyMap<string, string> = new Map([
  ["\\", "\\"],
  ['"', '"'],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
]);

function codeName(point: string): string {
  const code = point.codePointAt(0) as number;
  return `U+${code.toString(16).toUpperCase().padStart(4, "0")}`;
}
