import { GauntletError } from "../base/errors.ts";
import {
  buildMatcher,
  charSet,
  complement,
  type Matcher,
  type Pattern,
  type Range,
} from "./automaton.ts";

// The two notations. Both refuse what they do not know: a pattern that means
// something else than its author thinks is worse than one that does not load.

const MAX_PATTERN_CHARS = 4096;
const MAX_GROUPS_DEEP = 64;
const MAX_REPEAT = 1000;

const LINE_BREAKS: readonly Range[] = [
  [0x0a, 0x0a],
  [0x0d, 0x0d],
  [0x2028, 0x2029],
];
const DIGIT: readonly Range[] = [[0x30, 0x39]];
const WORD: readonly Range[] = [
  [0x30, 0x39],
  [0x41, 0x5a],
  [0x5f, 0x5f],
  [0x61, 0x7a],
];
const SPACE: readonly Range[] = [
  [0x09, 0x0d],
  [0x20, 0x20],
  [0xa0, 0xa0],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x2028, 0x2029],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
  [0xfeff, 0xfeff],
];
const ANY = charSet([], true);
const SLASH: Range = [0x2f, 0x2f];

export function compileRegex(source: string, ignoreCase = false): Matcher {
  return buildMatcher(new RegexReader(source, ignoreCase).read(), ignoreCase);
}

// *   any run of characters without a slash
// **  any run of characters; **/ also matches nothing
// ?   one character that is not a slash
// [a-z] [!a-z]  one character, {a,b} either, \ takes the next one as it is
// The whole text has to match.
export function compileGlob(source: string, ignoreCase = false): Matcher {
  const body = new GlobReader(source).read();
  return buildMatcher(
    {
      kind: "sequence",
      items: [
        { kind: "assert", what: "start" },
        body,
        { kind: "assert", what: "end" },
      ],
    },
    ignoreCase,
  );
}

class Reader {
  readonly points: readonly string[];
  index = 0;
  depth = 0;

  constructor(source: string) {
    if (source.length > MAX_PATTERN_CHARS) {
      throw new GauntletError(
        "limit-exceeded",
        `a pattern has at most ${MAX_PATTERN_CHARS} characters`,
      );
    }
    this.points = [...source];
  }

  get char(): string | undefined {
    return this.points[this.index];
  }

  take(char: string): boolean {
    if (this.char !== char) return false;
    this.index += 1;
    return true;
  }

  fail(message: string, at = this.index): never {
    throw new GauntletError(
      "invalid-argument",
      `${message}, at character ${at + 1} of the pattern`,
    );
  }

  nested<T>(read: () => T): T {
    if (this.depth >= MAX_GROUPS_DEEP) this.fail("groups nest too deep");
    this.depth += 1;
    const value = read();
    this.depth -= 1;
    return value;
  }
}

function literal(char: string): Pattern {
  const point = char.codePointAt(0) as number;
  return { kind: "set", set: charSet([[point, point]]) };
}

function sequence(items: readonly Pattern[]): Pattern {
  return items.length === 1
    ? (items[0] as Pattern)
    : { kind: "sequence", items };
}

const SYNTAX = "^$\\.*+?()[]{}|/";
const CONTROL: Readonly<Record<string, number>> = {
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  "0": 0,
};

class RegexReader extends Reader {
  readonly #word: readonly Range[];

  constructor(source: string, ignoreCase: boolean) {
    super(source);
    // The two letters outside ASCII that fold into it.
    this.#word = ignoreCase
      ? [...WORD, [0x17f, 0x17f], [0x212a, 0x212a]]
      : WORD;
  }

  read(): Pattern {
    const pattern = this.#either();
    if (this.char !== undefined) this.fail("a ) that closes nothing");
    return pattern;
  }

  #either(): Pattern {
    const items = [this.#sequence()];
    while (this.take("|")) items.push(this.#sequence());
    return items.length === 1
      ? (items[0] as Pattern)
      : { kind: "either", items };
  }

  #sequence(): Pattern {
    const items: Pattern[] = [];
    while (this.char !== undefined && this.char !== "|" && this.char !== ")") {
      items.push(this.#repeated());
    }
    return sequence(items);
  }

  #repeated(): Pattern {
    const start = this.index;
    const item = this.#atom();
    const bounds = this.#bounds();
    if (bounds === undefined) return item;
    if (item.kind === "assert") {
      this.fail("a repeat after something that matches no character", start);
    }
    const greedy = !this.take("?");
    if (this.char === "+") {
      this.fail("possessive repeats do not exist here, and are not needed");
    }
    if (this.char === "*" || this.char === "?" || this.char === "{") {
      this.fail("a repeat after a repeat");
    }
    return { kind: "repeat", item, ...bounds, greedy };
  }

  #bounds(): { min: number; max: number } | undefined {
    const forever = Number.POSITIVE_INFINITY;
    if (this.take("*")) return { min: 0, max: forever };
    if (this.take("+")) return { min: 1, max: forever };
    if (this.take("?")) return { min: 0, max: 1 };
    const start = this.index;
    if (!this.take("{")) return undefined;
    const min = this.#count();
    let max: number | undefined = min;
    if (this.take(",")) max = this.char === "}" ? forever : this.#count();
    if (min === undefined || max === undefined || !this.take("}")) {
      this.fail(
        "{ starts a repeat such as {2,5}; write \\{ for a brace",
        start,
      );
    }
    if (max < min) this.fail("the repeat ends before it starts", start);
    if (min > MAX_REPEAT || (max !== forever && max > MAX_REPEAT)) {
      this.fail(`a repeat counts to at most ${MAX_REPEAT}`, start);
    }
    return { min, max };
  }

  #count(): number | undefined {
    let digits = "";
    while (this.char !== undefined && this.char >= "0" && this.char <= "9") {
      digits += this.char;
      this.index += 1;
    }
    return digits === "" ? undefined : Number(digits);
  }

  #atom(): Pattern {
    const start = this.index;
    const char = this.char as string;
    this.index += 1;
    switch (char) {
      case ".":
        return { kind: "set", set: charSet(LINE_BREAKS, true) };
      case "^":
        return { kind: "assert", what: "start" };
      case "$":
        return { kind: "assert", what: "end" };
      case "(":
        return this.nested(() => this.#group(start));
      case "[":
        return this.#class(start);
      case "\\":
        return this.#escape(start);
      case "*":
      case "+":
      case "?":
        return this.fail(`${char} has nothing to repeat`, start);
      case "{":
      case "}":
      case "]":
        return this.fail(`write \\${char} for this character`, start);
      default:
        return literal(char);
    }
  }

  #group(start: number): Pattern {
    if (this.take("?") && !this.take(":")) {
      const next = this.char;
      if (next === "=" || next === "!" || next === "<") {
        this.fail("lookaround and named groups do not exist here", start);
      }
      this.fail(
        "a group starts with ( or (?:. For case, write ignoring case after the pattern",
        start,
      );
    }
    const inner = this.#either();
    if (!this.take(")")) this.fail("a ( that is never closed", start);
    // Keeps a repeat after (^) from reading as a repeat after ^.
    return { kind: "sequence", items: [inner] };
  }

  #escape(start: number): Pattern {
    if (this.char === "b" || this.char === "B") {
      const what = this.char === "b" ? "word" : "not-word";
      this.index += 1;
      return { kind: "assert", what };
    }
    return { kind: "set", set: charSet(this.#escaped(start, false)) };
  }

  // What follows a backslash, as the characters it stands for.
  #escaped(start: number, inClass: boolean): readonly Range[] {
    const char = this.char;
    if (char === undefined) this.fail("a backslash with nothing after", start);
    this.index += 1;
    switch (char) {
      case "d":
        return DIGIT;
      case "D":
        return complement(DIGIT);
      case "w":
        return this.#word;
      case "W":
        return complement(this.#word);
      case "s":
        return SPACE;
      case "S":
        return complement(SPACE);
      case "x":
        return this.#hex(start, 2);
      case "u":
        if (this.take("{")) {
          let digits = "";
          while (this.char !== undefined && this.char !== "}") {
            digits += this.char;
            this.index += 1;
          }
          if (!this.take("}")) this.fail("\\u{ is never closed", start);
          return this.#point(start, digits, 6);
        }
        return this.#hex(start, 4);
    }
    const control = CONTROL[char];
    if (control !== undefined) {
      if (char === "0" && this.char !== undefined && /\d/.test(this.char)) {
        this.fail("octal escapes do not exist here", start);
      }
      return [[control, control]];
    }
    if (/[1-9]/.test(char) || char === "k") {
      this.fail("references back to a group do not exist here", start);
    }
    if (SYNTAX.includes(char) || (inClass && char === "-")) {
      const point = char.codePointAt(0) as number;
      return [[point, point]];
    }
    return this.fail(`\\${char} is not an escape`, start);
  }

  #hex(start: number, length: number): readonly Range[] {
    const digits = this.points.slice(this.index, this.index + length).join("");
    if (digits.length !== length) this.fail("too few hex digits", start);
    this.index += length;
    return this.#point(start, digits, length);
  }

  #point(start: number, digits: string, most: number): readonly Range[] {
    const point = Number.parseInt(digits, 16);
    if (
      !/^[0-9a-fA-F]+$/.test(digits) ||
      digits.length > most ||
      point > 0x10ffff
    ) {
      this.fail(`${digits} is not a character code`, start);
    }
    return [[point, point]];
  }

  #class(start: number): Pattern {
    const negated = this.take("^");
    const ranges: Range[] = [];
    if (this.char === "]") this.fail("an empty class matches nothing", start);
    while (!this.take("]")) {
      const at = this.index;
      const low = this.#member(start);
      const next = this.points[this.index + 1];
      if (this.char !== "-" || next === "]" || next === undefined) {
        ranges.push(...low);
        continue;
      }
      this.index += 1;
      const high = this.#member(start);
      const from = pointOf(low);
      const to = pointOf(high);
      if (from === undefined || to === undefined) {
        this.fail("a range goes from one character to another", at);
      }
      if (to < from) this.fail("the range runs backwards", at);
      ranges.push([from, to]);
    }
    return { kind: "set", set: charSet(ranges, negated) };
  }

  #member(start: number): readonly Range[] {
    const at = this.index;
    const char = this.char;
    if (char === undefined) this.fail("a [ that is never closed", start);
    this.index += 1;
    if (char === "\\") return this.#escaped(at, true);
    const point = char.codePointAt(0) as number;
    return [[point, point]];
  }
}

function pointOf(ranges: readonly Range[]): number | undefined {
  const [first] = ranges;
  return ranges.length === 1 && first && first[0] === first[1]
    ? first[0]
    : undefined;
}

class GlobReader extends Reader {
  read(): Pattern {
    return this.#sequence();
  }

  #sequence(): Pattern {
    const items: Pattern[] = [];
    for (;;) {
      const char = this.char;
      if (char === undefined) break;
      if (this.depth > 0 && (char === "," || char === "}")) break;
      const start = this.index;
      this.index += 1;
      if (char === "*") items.push(this.#star(start));
      else if (char === "?") items.push(notSlash);
      else if (char === "[") items.push(this.#class(start));
      else if (char === "{") items.push(this.nested(() => this.#braces(start)));
      else if (char === "\\") {
        const next = this.char;
        if (next === undefined) {
          this.fail("a backslash with nothing after", start);
        }
        this.index += 1;
        items.push(literal(next));
      } else if (char === "}" || char === "]") {
        this.fail(`write \\${char} for this character`, start);
      } else items.push(literal(char));
    }
    return sequence(items);
  }

  #star(start: number): Pattern {
    if (this.char !== "*") return many(notSlash);
    while (this.take("*"));
    const before = this.points[start - 1];
    const everything = many({ kind: "set", set: ANY });
    const segment = before === undefined || before === "/";
    if (!segment || !this.take("/")) return everything;
    return {
      kind: "repeat",
      item: { kind: "sequence", items: [everything, literal("/")] },
      min: 0,
      max: 1,
      greedy: true,
    };
  }

  #braces(start: number): Pattern {
    const items = [this.#sequence()];
    while (this.take(",")) items.push(this.#sequence());
    if (!this.take("}")) this.fail("a { that is never closed", start);
    return { kind: "either", items };
  }

  #class(start: number): Pattern {
    const negated = this.take("!") || this.take("^");
    const ranges: Range[] = [];
    do {
      const low = this.#member(start);
      const next = this.points[this.index + 1];
      if (this.char === "-" && next !== "]" && next !== undefined) {
        this.index += 1;
        const high = this.#member(start);
        if (high < low) this.fail("the range runs backwards", start);
        ranges.push([low, high]);
      } else ranges.push([low, low]);
    } while (!this.take("]"));
    // A class does not match a slash either way, like * and ?.
    return {
      kind: "set",
      set: negated
        ? charSet([...ranges, SLASH], true)
        : charSet(withoutSlash(ranges)),
    };
  }

  #member(start: number): number {
    let char = this.char;
    this.index += 1;
    if (char === "\\") {
      char = this.char;
      this.index += 1;
    }
    if (char === undefined) this.fail("a [ that is never closed", start);
    return char.codePointAt(0) as number;
  }
}

const notSlash: Pattern = { kind: "set", set: charSet([SLASH], true) };

function many(item: Pattern): Pattern {
  return {
    kind: "repeat",
    item,
    min: 0,
    max: Number.POSITIVE_INFINITY,
    greedy: true,
  };
}

function withoutSlash(ranges: readonly Range[]): Range[] {
  return ranges.flatMap(([low, high]): Range[] => {
    if (low > 0x2f || high < 0x2f) return [[low, high]];
    const parts: Range[] = [];
    if (low < 0x2f) parts.push([low, 0x2e]);
    if (high > 0x2f) parts.push([0x30, high]);
    return parts;
  });
}
