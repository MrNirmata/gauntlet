import { isSecret } from "../base/secrets.ts";

// name=value and name: value in text that is not JSON: a .env file, YAML, a
// shell command, source code. base reads the fields of JSON. This is a scanner
// and not a pattern, since a pattern has to say how a value ends in one way,
// and every kind of file has its own. When the end is in doubt, or the text
// was cut before it, more is hidden and not less.

const REDACTED = "[redacted]";

const MAX_NAME = 128;
// The shortest name that can be a secret is "token".
const MIN_NAME = 5;
const MAX_GAP = 8;
const NAME = /[\w.$-]/;
const QUOTES = "\"'`";
// What may stand before NAME=value on a line of its own. A lower case name
// further in is more often an argument in source code.
const LINE_START =
  /^(?:[ \t]*(?:-|export|set|setx|ENV|ARG|declare(?: -\w+)?)[ \t]+)?$/;
const LOUD = /^[A-Z][A-Z\d_]*$/;
const MIN_BARE = 8;
// How much of a line before a name is looked at.
const MAX_LEAD = 64;

export function scrubAssignments(text: string): string {
  let clean = "";
  let done = 0;
  const marks = /[:=]/g;
  const runs = new Runs(text);
  for (let match = marks.exec(text); match; match = marks.exec(text)) {
    const at = match.index;
    let after = at + 1;
    while (after < at + 3 && isMark(text[after])) after += 1;
    marks.lastIndex = after;
    // An arrow, and the start of a URL.
    if (text[after] === ">" || text.startsWith("//", after)) continue;
    const name = nameBefore(text, at, done);
    if (!name || !isSecret(name.text, "text")) continue;
    let start = after;
    while (start - after < MAX_GAP && isBlank(text[start])) start += 1;
    const end = endOfValue(text, runs, name, { at, after, start });
    if (end <= start) continue;
    const quote = opening(text, start);
    clean += `${text.slice(done, start)}${quote}${REDACTED}${quote}`;
    done = end;
    marks.lastIndex = end;
  }
  return done === 0 ? text : clean + text.slice(done);
}

function isMark(character: string | undefined): boolean {
  return character === ":" || character === "=";
}

function isBlank(character: string | undefined): boolean {
  return character === " " || character === "\t";
}

function isQuote(character: string | undefined): boolean {
  return character !== undefined && QUOTES.includes(character);
}

type Name = {
  readonly start: number;
  readonly end: number;
  readonly text: string;
};

// "password", password?, env["password"], \"password\", and password != are
// all the name password.
const BETWEEN = /[\s"'`\\\]?!<>+]/;

function nameBefore(
  text: string,
  mark: number,
  from: number,
): Name | undefined {
  let end = mark;
  while (mark - end < MAX_GAP && BETWEEN.test(text[end - 1] ?? "x")) end -= 1;
  let start = end;
  while (
    start > from &&
    end - start < MAX_NAME &&
    NAME.test(text[start - 1] as string)
  ) {
    start -= 1;
  }
  if (end - start < MIN_NAME) return undefined;
  return { start, end, text: text.slice(start, end) };
}

// The quote a value starts with: one character, three in a row, or one with
// the backslashes it has inside another string. "" when there is none.
function opening(text: string, start: number): string {
  let at = start;
  while (text[at] === "\\" && at - start < MAX_GAP) at += 1;
  const quote = text[at];
  if (quote === undefined || !isQuote(quote)) return "";
  if (at === start && text.startsWith(quote.repeat(3), start)) {
    return quote.repeat(3);
  }
  return text.slice(start, at + 1);
}

type Place = {
  readonly at: number;
  readonly after: number;
  readonly start: number;
};

// Where the value ends, or the start when it is not taken for a secret.
function endOfValue(
  text: string,
  runs: Runs,
  name: Name,
  { at, after, start }: Place,
): number {
  if (start >= text.length || text.startsWith(REDACTED, start)) return start;
  const quote = opening(text, start);
  if (quote !== "") {
    const inner = start + quote.length;
    // Empty, or done before.
    if (quote.length < 3 && text.startsWith(quote, inner)) return start;
    if (text.startsWith(REDACTED, inner)) return start;
    return endOfQuoted(text, start, quote);
  }
  const before = text[name.start - 1];
  // https://host/path?token=... goes on after the value.
  if (before === "?" || before === "&") {
    return endOf(text, start, /[&#\s"'<>]/g);
  }
  if (name.text.startsWith("--")) return runs.endOf(start);

  const lead = text.slice(Math.max(0, name.start - MAX_LEAD), name.start);
  const indent = lead.slice(lead.lastIndexOf("\n") + 1);
  const startsLine = indent !== lead || name.start <= MAX_LEAD;
  const tight = after === at + 1 && after === start && name.end === at;
  const alone =
    LINE_START.test(indent) || (LOUD.test(name.text) && indent.trim() === "");
  if (text[at] === "=" && tight && startsLine && alone) {
    return endOfLine(text, start);
  }
  if (text[at] === ":" && startsLine) {
    const block = /^[|>][+-]?\d?[ \t]*\r?\n/.exec(
      text.slice(start, start + MAX_LEAD),
    );
    if (block) {
      const blank = indent.length - indent.trimStart().length;
      return endOfBlock(text, start + block[0].length, blank);
    }
  }
  return endOfBare(text, runs, start);
}

function endOf(text: string, start: number, stop: RegExp): number {
  stop.lastIndex = start;
  return stop.exec(text)?.index ?? text.length;
}

// A line that ends in a backslash goes on in the next.
function endOfLine(text: string, start: number): number {
  let from = start;
  for (;;) {
    const end = endOf(text, from, /\r?\n/g);
    if (end === text.length || text[end - 1] !== "\\") return end;
    from = text.indexOf("\n", end) + 1;
  }
}

// The lines under it that are further in than the name.
function endOfBlock(text: string, start: number, indent: number): number {
  let end = start;
  while (end < text.length) {
    const content = endOf(text, end, /[^ \t]/g);
    const empty = text[content] === "\n" || text[content] === "\r";
    if (!empty && content - end <= indent) break;
    const next = text.indexOf("\n", content);
    if (next === -1) return text.length;
    end = next + 1;
  }
  return end - 1;
}

// To the quote that closes it, whatever is inside, line breaks too. Without
// one the text was cut, and the rest of it is the value. 'it''s' in SQL and
// YAML and "a"'b' in a shell are one value.
function endOfQuoted(text: string, start: number, opened: string): number {
  let quote = opened;
  let at = start + quote.length;
  // The string around an escaped quote ends at a bare one.
  const around = quote.startsWith("\\") ? quote.at(-1) : undefined;
  while (at < text.length) {
    if (text.startsWith(quote, at)) {
      at += quote.length;
      const next = text[at];
      if (next === undefined || quote.length > 1) return at;
      if (isQuote(next)) {
        quote = next;
        at += 1;
        continue;
      }
      return /[\w$]/.test(next) ? endOf(text, at, /[\s"'`,;)}\]]/g) : at;
    }
    if (text[at] === around) return at;
    if (text[at] !== "\\") {
      at += 1;
    } else {
      // Inside another string a quote of the value has three backslashes.
      at += around !== undefined && text[at + 1] === "\\" ? 4 : 2;
    }
  }
  return text.length;
}

const CLOSERS = ",;)}]\"'`";
const CALL = /^[A-Za-z_$][\w$.]{0,127}[([]/;
const REFERENCE =
  /^(?:\$[{(]|(?:process\.env|import\.meta|os\.environ|this|self)\b|<)/;

// Without quotes it can be code, where a type, a variable, or a call stands in
// this place. An agent that writes the file back would write "[redacted]" over
// it. So a value has to have a digit, and must not read like a call.
function endOfBare(text: string, runs: Runs, start: number): number {
  const run = runs.endOf(start);
  if (runs.lastDigit < start) return start;
  let end = run;
  while (end > start && CLOSERS.includes(text[end - 1] as string)) end -= 1;
  if (end - start < MIN_BARE || runs.lastDigit >= end) return start;
  const head = text.slice(start, start + MAX_NAME + 1);
  if (REFERENCE.test(head)) return start;
  // A call whose arguments have spaces goes on after the run.
  const closed = /[)\]]/.test(text.slice(end, run)) || text[run] === " ";
  return CALL.test(head) && closed ? start : end;
}

// Runs of text without white space. Many names can stand in one, and each
// would otherwise read it to its end.
class Runs {
  readonly #text: string;
  #end = -1;
  lastDigit = -1;

  constructor(text: string) {
    this.#text = text;
  }

  endOf(start: number): number {
    if (start < this.#end) return this.#end;
    this.#end = endOf(this.#text, start, /\s/g);
    let at = this.#end - 1;
    while (at >= start && !/\d/.test(this.#text[at] as string)) at -= 1;
    this.lastDigit = at;
    return this.#end;
  }
}
