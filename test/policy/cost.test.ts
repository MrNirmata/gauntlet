import { describe, expect, it } from "vitest";
import type { Json, JsonObject } from "../../src/base/json.ts";
import { Prng } from "../../src/base/prng.ts";
import { BUILTINS } from "../../src/policy/builtins.ts";
import { compilePolicy } from "../../src/policy/engine.ts";
import { compileGlob, compileRegex } from "../../src/policy/pattern.ts";
import type { CallContext } from "../../src/policy/types.ts";

const LARGE = 50_000;
const FEW_STEPS = 2000;
const long = "a".repeat(LARGE);
const other = `${long.slice(1)}b`;
const many = (item: Json): Json[] => new Array<Json>(LARGE).fill(item);
const wide = Object.fromEntries(
  Array.from({ length: LARGE }, (_, index) => [`k${index}`, index]),
);

function reasonFor(condition: string, args: JsonObject, maxSteps: number) {
  const call: CallContext = {
    server: "s",
    tool: "t",
    toolEffect: "read",
    args,
    principal: "p",
    session: "s",
    taint: "trusted",
    now: 0,
    labels: {},
  };
  const policy = compilePolicy(`rule r { when ${condition} allow }`, {
    maxSteps,
  });
  const { effect, reason } = policy.evaluate(call);
  return `${effect}: ${reason}`;
}

// One condition or more for each function, with an input that makes it work.
// What takes the same time for every input runs over a long list.
const FUNCTIONS: Readonly<
  Record<string, readonly (readonly [string, Json])[]>
> = {
  size: [
    ["size(args.x) > 1B", long],
    ["size(args.x) > 1B", wide],
    ["size(args.x) > 1B", many(1)],
    ["size(args.x) > 1B", { [long]: 1 }],
  ],
  count: [
    ["count(args.x) > 1", wide],
    ["any(i in args.x, count(i) > 1)", many([])],
  ],
  keys: [["count(keys(args.x)) > 1", wide]],
  type: [['any(i in args.x, type(i) == "null")', many(1)]],
  lower: [['lower(args.x) == "b"', long]],
  starts_with: [
    ["starts_with(args.x, args.x)", long],
    ["starts_with(args.x, args.x)", many("a")],
    ["starts_with(args.x, args.x)", [long]],
  ],
  clean_path: [['clean_path(args.x) == "b"', long]],
  scheme: [['scheme(args.x) == "b"', `http://a.test/${long}`]],
  host: [['host(args.x) == "b"', `http://a.test/${long}`]],
  port: [["port(args.x) == 1", `http://a.test/${long}`]],
  is_private_host: [["is_private_host(args.x)", long]],
  command_words: [["count(command_words(args.x)) == 2", long]],
  plain_command: [["plain_command(args.x)", long]],
};

const OPERATORS: readonly (readonly [string, JsonObject])[] = [
  ["args.x == args.y", { x: long, y: other }],
  ["args.x != args.y", { x: long, y: other }],
  ["args.x == args.y", { x: many(1), y: many(1) }],
  ["args.x == args.y", { x: [long], y: [other] }],
  ["args.x in args.y", { x: 1, y: many(2) }],
  ["args.x in args.y", { x: long, y: [other] }],
  ['args.x within "/a"', { x: `/${long}` }],
  ["args.x within args.y", { x: "/a", y: `/${long}` }],
  ["args.x within args.y", { x: "/a", y: many("/b") }],
  ['args.x matches "*b"', { x: long }],
  ['args.x ~ "b"', { x: long }],
  ["any(i in args.x, i > 1)", { x: many(1) }],
  ["any(i in args.x, i + 1 > 9)", { x: many(1) }],
  ["any(i in args.x, i * 2 > 9)", { x: many(1) }],
  ["any(i in args.x, -i > 9)", { x: many(1) }],
  ["any(i in args.x, has(i.a))", { x: many({}) }],
  ["any(i in args.x, (i.a ?? 1) == 2)", { x: many({}) }],
  ["any(i in args.x, i and true)", { x: many(false) }],
  ["any(i in args.x, i or false)", { x: many(false) }],
  ["all(i in args.x, not i)", { x: many(false) }],
];

describe("steps", () => {
  const stopped = `deny: the call takes more than ${FEW_STEPS} steps to decide`;

  it("are charged by every function", () => {
    expect(Object.keys(FUNCTIONS).sort()).toEqual([...BUILTINS.keys()].sort());
    for (const [name, cases] of Object.entries(FUNCTIONS)) {
      for (const [index, [condition, x]] of cases.entries()) {
        const where = `${name}, case ${index}`;
        expect(reasonFor(condition, { x }, FEW_STEPS), where).toBe(stopped);
      }
    }
  });

  it.each(OPERATORS)("are charged by %s", (condition, args) => {
    expect(reasonFor(condition, args, FEW_STEPS)).toBe(stopped);
  });

  // The default limit has to mean about the same time whatever burns it.
  // 40 ms is usual on a laptop; the bound leaves room for a slow machine.
  const accented = "é".repeat(30_000);
  const command = "a".repeat(30_000);
  it.each<readonly [string, string, JsonObject]>([
    [
      "accented paths",
      'any(i in args.l, i within "/é")',
      { l: many(`/${accented}`) },
    ],
    [
      "accented paths, ignoring case",
      'any(i in args.l, i within "/é" ignoring case)',
      { l: many(`/${accented}`) },
    ],
    [
      "accented text",
      'any(i in args.l, lower(i) == "b")',
      { l: many(accented) },
    ],
    [
      "accented hosts",
      'any(i in args.l, host(i) == "b")',
      { l: many(`http://${"é".repeat(40)}.test/`) },
    ],
    [
      "short strings against a large pattern",
      'any(i in args.l, i ~ "^(a{1000}){4}$")',
      { l: new Array<Json>(600_000).fill("") },
    ],
    [
      "commands with many tildes",
      "any(i in args.l, count(command_words(i)) == 9)",
      { l: many("a~".repeat(30_000)) },
    ],
    [
      "commands with many equals signs",
      "any(i in args.l, count(command_words(i)) == 9)",
      { l: many(`${command}-${"=".repeat(30_000)}`) },
    ],
    [
      "equal strings",
      "any(i in args.l, i == args.x)",
      { l: many(other), x: long },
    ],
    [
      "a long root and short paths",
      "any(i in args.l, i within args.x)",
      { l: many("/a"), x: `/${accented}` },
    ],
  ])("bound the time for %s", (_, condition, args) => {
    const start = process.hrtime.bigint();
    reasonFor(condition, args, 5_000_000);
    expect(Number(process.hrtime.bigint() - start) / 1e6).toBeLessThan(500);
  });
});

describe("a repeat of nothing", () => {
  const nested = (inner: string, repeat: string, levels: number): string =>
    `${"(".repeat(levels)}${inner}${`)${repeat}`.repeat(levels)}`;

  it.each([
    nested("", "{1000}", 4),
    nested("", "{1000}", 60),
    nested("a{0}", "{1000}", 60),
    nested("", "{1000,}", 3),
    `(${"()".repeat(1900)}a){1000}`,
    `((${"()".repeat(1900)}a){60}){60}`,
    nested("|", "{1000}", 60),
    nested("^", "{1000}", 60),
    nested("", "{0,1000}", 60),
  ])("compiles or is refused at once, case %#", (pattern) => {
    const start = process.hrtime.bigint();
    try {
      compileRegex(pattern);
    } catch (error) {
      expect(String(error)).toContain("too large");
    }
    expect(Number(process.hrtime.bigint() - start) / 1e6).toBeLessThan(500);
  });

  it("matches what one round of it matches", () => {
    expect(compileRegex(nested("", "{1000}", 10)).test("x")).toBe(true);
    expect(compileRegex(`^${nested("", "{1000}", 3)}a$`).test("a")).toBe(true);
    expect(compileRegex(`^${nested("", "{1000}", 3)}a$`).test("b")).toBe(false);
    expect(compileRegex("^((a|){3}){2}$").test("aaaaaa")).toBe(true);
    expect(compileRegex("^((a|){3}){2}$").test("aaaaaaa")).toBe(false);
  });

  it("does not come from deep groups that hold something", () => {
    const deep = nested("a", "", 60);
    expect(compileRegex(`^${deep}{1000}$`).test("a".repeat(1000))).toBe(true);
    expect(compileGlob("{a,{b,c}}*").test("cd")).toBe(true);
  });
});

describe("a matcher", () => {
  it("answers the same after a run that was stopped", () => {
    const patterns = ["(a|ab)*c$", "^(a{3}|b)+$", "\\bab\\b", "a.{5}b"];
    for (let seed = 0; seed < 2000; seed += 1) {
      const prng = new Prng(`stop/${seed}`);
      const pattern = prng.pick(patterns);
      const used = compileRegex(pattern);
      for (let round = 0; round < 5; round += 1) {
        const text = Array.from({ length: prng.int(20) }, () =>
          prng.pick(["a", "b", "c", " "]),
        ).join("");
        let left = prng.int(60);
        try {
          used.test(text, (steps) => {
            left -= steps;
            if (left < 0) throw new Error("stopped");
          });
        } catch (error) {
          expect(String(error)).toContain("stopped");
        }
        const fresh = compileRegex(pattern).find(text, 0);
        expect(
          used.find(text, 0),
          `seed ${seed}: ${pattern} on ${text}`,
        ).toEqual(fresh);
      }
    }
  });
});

describe("the patterns of one policy", () => {
  it("have a size together", () => {
    const rules = Array.from(
      { length: 2000 },
      (_, index) =>
        `rule r${index} { when tool ~ "(a{1000}){4}b${index}" ask }`,
    );
    const start = process.hrtime.bigint();
    expect(() => compilePolicy(rules.join("\n"))).toThrow(
      "the patterns of the policy are too large together",
    );
    expect(Number(process.hrtime.bigint() - start) / 1e6).toBeLessThan(1000);
  });
});
