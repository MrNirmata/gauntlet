import { describe, expect, it } from "vitest";
import { messageOf } from "../../src/base/errors.ts";
import { Prng } from "../../src/base/prng.ts";
import { foldPoint } from "../../src/policy/automaton.ts";
import { compileGlob, compileRegex } from "../../src/policy/pattern.ts";
import { REDACTED, redactText } from "../../src/policy/redact.ts";
import { GLOBS } from "./generate.ts";
import { naiveGlob } from "./reference.ts";

const ALPHABET = ["a", "b", "A", "_", "1", " ", "-", "\n", "é", "É", "🙂", "ſ"];

function randomText(prng: Prng, most: number): string {
  return Array.from({ length: prng.int(most + 1) }, () =>
    prng.pick(ALPHABET),
  ).join("");
}

// nullable repeats are left out where the reach of a match is compared: what
// a backtracking engine does with an empty turn of a loop is its own.
function randomPattern(
  prng: Prng,
  depth: number,
  repeatEmpty: boolean,
): string {
  const inner = (): string => randomPattern(prng, depth - 1, repeatEmpty);
  const atom = (): string =>
    prng.pick([
      "a",
      "b",
      "é",
      "🙂",
      ".",
      "\\w",
      "\\W",
      "\\d",
      "\\D",
      "\\s",
      "\\S",
      "[ab]",
      "[^a]",
      "[a-z]",
      "[^\\w-]",
      "[\\]\\-_]",
      "[^\\d\\s]",
      "\\u00e9",
      "\\x41",
      "\\u{1f642}",
    ]);
  if (depth <= 0) return atom();
  const repeat = (): string => {
    const mark = prng.pick(["*", "+", "?", "{2}", "{1,3}", "{0,2}", "{2,}"]);
    const lazy = prng.chance(0.3) ? "?" : "";
    const body = repeatEmpty ? `(?:${inner()})` : atom();
    return `${body}${mark}${lazy}`;
  };
  return prng.pick([
    atom,
    repeat,
    repeat,
    () => `${inner()}${inner()}`,
    () => `(${inner()}|${inner()})`,
    () => `(?:${inner()}|)`,
    () => prng.pick(["^", "$", "\\b", "\\B"]) + inner(),
    () => inner() + prng.pick(["^", "$", "\\b", "\\B"]),
  ])();
}

// V8 lets an empty match start between the two halves of a character outside
// the basic plane, which the specification does not.
function halved(text: string, index: number): boolean {
  return (text.codePointAt(index - 1) ?? 0) > 0xffff;
}

describe("regular expressions", () => {
  it("match where RegExp does", () => {
    for (let seed = 0; seed < 6000; seed += 1) {
      const prng = new Prng(seed);
      const pattern = randomPattern(prng, 4, true);
      const ignoreCase = prng.chance(0.3);
      const theirs = new RegExp(pattern, ignoreCase ? "iu" : "u");
      const ours = compileRegex(pattern, ignoreCase);
      for (let round = 0; round < 8; round += 1) {
        const text = randomText(prng, 8);
        const found = theirs.exec(text);
        if (found && halved(text, found.index)) continue;
        expect(
          ours.test(text),
          `seed ${seed}: /${pattern}/${ignoreCase ? "i" : ""} on ${JSON.stringify(text)}`,
        ).toBe(found !== null);
      }
    }
  });

  it("find the match that RegExp finds, greedy and lazy", () => {
    for (let seed = 0; seed < 4000; seed += 1) {
      const prng = new Prng(`find/${seed}`);
      const pattern = randomPattern(prng, 4, false);
      const theirs = new RegExp(pattern, "gu");
      const ours = compileRegex(pattern);
      for (let round = 0; round < 6; round += 1) {
        const text = randomText(prng, 10);
        theirs.lastIndex = 0;
        const found = theirs.exec(text);
        if (found && halved(text, found.index)) continue;
        expect(
          ours.find(text, 0),
          `seed ${seed}: /${pattern}/ on ${JSON.stringify(text)}`,
        ).toEqual(
          found
            ? { start: found.index, end: found.index + found[0].length }
            : undefined,
        );
      }
    }
  });

  it("fold case the way RegExp does, for every character", () => {
    const wrong: string[] = [];
    for (let point = 1; point < 0x1ea00; point += 1) {
      if (point >= 0xd800 && point < 0xe000) continue;
      const folded = foldPoint(point);
      if (folded === point) continue;
      const hex = (code: number): string => `\\u{${code.toString(16)}}`;
      const same = new RegExp(`^${hex(folded)}$`, "iu");
      if (!same.test(String.fromCodePoint(point))) {
        wrong.push(point.toString(16));
      }
    }
    expect(wrong).toEqual([]);
    for (const text of ["K", "\u212a", "s", "\u017f", "ǅ", "Σ", "ς"]) {
      for (const other of ["k", "S", "\u017f", "ǆ", "σ", "ı", "İ", "i"]) {
        expect(
          compileRegex(`^${other}$`, true).test(text),
          `${text} ${other}`,
        ).toBe(new RegExp(`^${other}$`, "iu").test(text));
      }
    }
  });

  it("take steps in proportion to the text where backtracking never ends", () => {
    for (const pattern of [
      "^(a+)+$",
      "^(a|a)*$",
      "^(a|aa)+$",
      "(.*)*b",
      "^(([a-z])+.)+[A-Z]([a-z])+$",
      "a{1,50}a{1,50}a{1,50}c",
    ]) {
      const matcher = compileRegex(pattern);
      const steps = (length: number): number => {
        let total = 0;
        const count = (spent: number): void => {
          total += spent;
        };
        expect(matcher.test(`${"a".repeat(length)}!`, count)).toBe(false);
        return total;
      };
      const ratio = steps(4000) / steps(2000);
      expect(ratio, pattern).toBeLessThan(2.1);
    }
  });

  it.each([
    ["(", "never closed"],
    ["a)", "closes nothing"],
    ["[a", "never closed"],
    ["[]", "empty class"],
    ["[b-a]", "backwards"],
    ["[\\d-z]", "one character to another"],
    ["*a", "nothing to repeat"],
    ["a**", "a repeat after a repeat"],
    ["a*+", "possessive"],
    ["^*", "matches no character"],
    ["a{2", "starts a repeat"],
    ["a{3,2}", "ends before it starts"],
    ["a{1,100000}", "at most 1000"],
    ["((a{1000}){1000}){1000}", "too large"],
    ["(?=a)", "lookaround"],
    ["(?<n>a)", "named groups"],
    ["(?i)a", "ignoring case"],
    ["(a)\\1", "back to a group"],
    ["\\q", "not an escape"],
    ["\\", "nothing after"],
    ["\\u{110000}", "not a character code"],
    ["a]", "write \\]"],
    ["(".repeat(1000), "too deep"],
    ["a".repeat(5000), "at most 4096"],
  ])("refuse %s", (pattern, reason) => {
    let message = "";
    try {
      compileRegex(pattern);
    } catch (error) {
      message = messageOf(error);
    }
    expect(message).toContain(reason);
  });

  it("refuse or agree with RegExp on any text at all", () => {
    const pieces = [..."ab()[]{}*+?|^$\\.-,1dwsbBuxk:=!<é/"];
    let accepted = 0;
    for (let seed = 0; seed < 30_000; seed += 1) {
      const prng = new Prng(`any/${seed}`);
      const pattern = Array.from({ length: 1 + prng.int(7) }, () =>
        prng.pick(pieces),
      ).join("");
      let ours: ReturnType<typeof compileRegex>;
      try {
        ours = compileRegex(pattern);
      } catch {
        continue;
      }
      accepted += 1;
      // What loads here loads there too, and means the same.
      const theirs = new RegExp(pattern, "u");
      for (const text of ["", "a", "ab", "aab1", "-,", "é/b", "dws"]) {
        expect(ours.test(text), `/${pattern}/ on "${text}"`).toBe(
          theirs.test(text),
        );
      }
    }
    expect(accepted).toBeGreaterThan(3000);
  });
});

describe("globs", () => {
  it("match what trying every split matches", () => {
    const parts = ["a", "b", "/", "*", "**", "**/", "?", "[!a]", "{a,b/}", "."];
    for (let seed = 0; seed < 5000; seed += 1) {
      const prng = new Prng(`glob/${seed}`);
      const pattern = Array.from({ length: prng.int(6) }, () =>
        prng.pick(parts),
      )
        .join("")
        // Three stars in a row have no meaning to compare.
        .replaceAll(/\*{3,}/g, "**");
      // The naive reader knows **/ only where a part of a path starts.
      if (/[^/]\*\*\//.test(pattern)) continue;
      const matcher = compileGlob(pattern);
      for (let round = 0; round < 6; round += 1) {
        const text = Array.from({ length: prng.int(6) }, () =>
          prng.pick(["a", "b", "/", "."]),
        ).join("");
        expect(matcher.test(text), `${pattern} on ${text}`).toBe(
          naiveGlob(pattern, text),
        );
      }
    }
  });

  it.each([
    ["http_*", "http_get", true],
    ["http_*", "xhttp_get", false],
    ["*.example.com", "example.com", false],
    ["*.example.com", "a.b.example.com", true],
    ["/a/*", "/a/b/c", false],
    ["/a/**", "/a/b/c", true],
    ["/a/**/c", "/a/c", true],
    ["/a/**/c", "/a/bc", false],
    ["**/.env", ".env", true],
    ["a**b", "a/x/b", true],
    ["[a-c]x", "bx", true],
    ["a[!b]c", "a/c", false],
    ["a[.-0]c", "a/c", false],
    ["[]]", "]", true],
    ["\\*", "*", true],
    ["\\*", "a", false],
    ["{a,{b,c}d}", "cd", true],
    ["*", "a\nb", true],
    ["a.c", "abc", false],
  ])("%s on %j is %s", (pattern, text, want) => {
    expect(compileGlob(pattern).test(text)).toBe(want);
  });

  it.each(["[a", "{a,b", "a}", "a]", "\\", "[b-a]"])("refuse %s", (pattern) => {
    expect(() => compileGlob(pattern)).toThrow(/at character \d+/);
  });

  it("ignore case when asked", () => {
    expect(compileGlob("/SRV/[a-c]*", true).test("/srv/Bin")).toBe(true);
    expect(compileGlob("/SRV/[!a-c]*", true).test("/srv/Bin")).toBe(false);
  });

  it("have a corpus with matches and misses in it", () => {
    const hits = GLOBS.filter((glob) => compileGlob(glob).test("/srv/a"));
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.length).toBeLessThan(GLOBS.length);
  });
});

describe("redaction", () => {
  it("leaves one mark for matches that touch or overlap", () => {
    expect(redactText("id=abc123 abc", ["abc\\d*", "c12"])).toBe(
      `id=${REDACTED} ${REDACTED}`,
    );
    expect(redactText("aabb", ["a", "b"])).toBe(REDACTED);
    expect(redactText("nothing", ["x*", "\\d+"])).toBe("nothing");
  });

  it("does what replaceAll does, for one pattern", () => {
    for (let seed = 0; seed < 800; seed += 1) {
      const prng = new Prng(`redact/${seed}`);
      const pattern = randomPattern(prng, 3, false);
      const text = randomText(prng, 14);
      // Private use, so no generated text holds it.
      const cut = "\ue000";
      const theirs = text
        .replaceAll(new RegExp(pattern, "gu"), (match) =>
          match === "" ? "" : cut,
        )
        .replaceAll(/\ue000+/g, REDACTED);
      expect(redactText(text, [pattern]), `/${pattern}/ on ${text}`).toBe(
        theirs,
      );
    }
  });

  it("hides the rest when it runs out of steps", () => {
    const text = `key=SECRET ${"a".repeat(5000)} tail`;
    const out = redactText(text, ["SECRET", "a+b"], 20_000);
    expect(out).toBe(REDACTED);
    expect(redactText(text, ["SECRET"], 100_000)).toBe(
      text.replace("SECRET", REDACTED),
    );
  });
});
