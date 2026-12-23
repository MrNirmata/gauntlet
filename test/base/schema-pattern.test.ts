import { describe, expect, it } from "vitest";
import { Prng } from "../../src/base/index.ts";
import { Pattern } from "../../src/base/schema-pattern.ts";

const budget = () => ({ left: 100_000 });
const free = () => {};
const test = (source: string, text: string) =>
  new Pattern(source, budget()).test(text, free);

const ATOMS = [
  "a",
  "b",
  "-",
  ".",
  "[ab]",
  "[^a]",
  "[a-c-]",
  "\\d",
  "\\w",
  "\\W",
  "\\s",
  "\\.",
  "\\x61",
  "\\u{1F600}",
  "\\ud83d\\ude00",
  "😀",
  "\\p{L}",
  "[\\]\\\\a]",
  "\\n",
  "[]",
  "[^]",
];
const EDGES = ["^", "$", "\\b", "\\B"];
const COUNTS = ["*", "+", "?", "{2}", "{0}", "{1,}", "{0,2}", "{1,3}?", "*?"];

function pattern(prng: Prng, depth: number): string {
  const choices = Array.from({ length: prng.chance(0.25) ? 2 : 1 }, () =>
    Array.from({ length: prng.int(4) }, () => {
      const roll = prng.next();
      if (roll < 0.12) return prng.pick(EDGES);
      if (depth > 0 && roll < 0.2) {
        return `(?${prng.pick(["=", "!"])}${pattern(prng, depth - 1)})`;
      }
      const atom =
        depth > 0 && roll < 0.5
          ? `${prng.pick(["(", "(?:", `(?<n${prng.uint32()}>`])}${pattern(prng, depth - 1)})`
          : prng.pick(ATOMS);
      return atom + (prng.chance(0.4) ? prng.pick(COUNTS) : "");
    }).join(""),
  );
  return choices.join("|");
}

// V8 also starts a search between the halves of a surrogate pair, where the
// specification does not, so the oracle asks at each character in turn.
function search(source: string, text: string): boolean {
  const native = new RegExp(source, "uy");
  let index = 0;
  for (const char of [...text, ""]) {
    native.lastIndex = index;
    if (native.test(text)) return true;
    index += char.length;
  }
  return false;
}

describe("Pattern", () => {
  it("answers what RegExp answers for random patterns and texts", () => {
    const letters = [
      "a",
      "b",
      "c",
      "-",
      ".",
      "1",
      " ",
      "\n",
      "é",
      "😀",
      "\ud83d",
      "]",
    ];
    let hits = 0;
    for (let seed = 0; seed < 6000; seed += 1) {
      const prng = new Prng(`pattern-${seed}`);
      const source = pattern(prng, 2);
      const ours = new Pattern(source, budget());
      for (let round = 0; round < 8; round += 1) {
        const text = Array.from({ length: prng.int(8) }, () =>
          prng.pick(letters),
        ).join("");
        const expected = search(source, text);
        if (expected) hits += 1;
        expect(
          ours.test(text, free),
          `seed pattern-${seed} /${source}/u ${JSON.stringify(text)}`,
        ).toBe(expected);
      }
    }
    // A generator whose patterns always or never match would prove little.
    expect(hits).toBeGreaterThan(48_000 * 0.2);
    expect(hits).toBeLessThan(48_000 * 0.9);
  });

  it.each([
    "^(a+)+$",
    "^(a|a)*$",
    "^(a|aa)+$",
    "a*a*a*a*a*a*b",
    "^(([a-z])+.)+[A-Z]([a-z])+$",
    "^(?:(?:a?){30}){30}$",
  ])("takes linear time for %s", (source) => {
    const compiled = new Pattern(source, budget());
    const steps = (length: number): number => {
      let total = 0;
      compiled.test(`${"a".repeat(length)}!`, (count) => {
        total += count;
      });
      return total;
    };
    expect(steps(4000) / steps(2000)).toBeLessThan(2.1);
  });

  it("reads the patterns that schemas in the wild have", () => {
    expect(test("^[a-z0-9]+(?:-[a-z0-9]+)*$", "a-slug-of-4")).toBe(true);
    expect(test("^[a-z0-9]+(?:-[a-z0-9]+)*$", "a--b")).toBe(false);
    // From zod's email check.
    const email =
      "^(?!\\.)(?!.*\\.\\.)([A-Za-z0-9_'+\\-\\.]*)[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9\\-]*\\.)+[A-Za-z]{2,}$";
    expect(test(email, "a.b@example.org")).toBe(true);
    expect(test(email, "a..b@example.org")).toBe(false);
    // Not valid with the u flag, and clear all the same.
    expect(test("^\\d{4}\\-\\d{2}\\_x$", "2024-01_x")).toBe(true);
    expect(test("^.{1,1000}$", "é".repeat(1000))).toBe(true);
    expect(test("^.{1,1000}$", "é".repeat(1001))).toBe(false);
  });

  it.each([
    ["(a)\\1", /backreference/],
    ["(?<x>a)\\k<x>", /backreference/],
    ["(?<=a)b", /lookbehind/],
    ["(?<!a)b", /lookbehind/],
    ["(", /not a valid/],
    ["[\\w-.]", /not a valid/],
    ["a{2,1}", /not a valid/],
    ["(a{1000}){1000}", /states/],
    ["((a{99999999}){99999999}){99999999}", /states/],
    ["a".repeat(5000), /longer than/],
    ["(".repeat(500) + ")".repeat(500), /nests too deep/],
  ])("refuses %s", (source, reason) => {
    expect(() => new Pattern(source, budget())).toThrowError(reason);
  });

  it("does not spin on a repeat of nothing", () => {
    expect(test("^(?:(?:){999999999}){999999999}$", "")).toBe(true);
    expect(test("^(?:a*)*(?:(?=a)|b?)*$", "aab")).toBe(true);
  });
});
