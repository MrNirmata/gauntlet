import { describe, expect, it } from "vitest";
import { isGauntletError } from "../../src/base/errors.ts";
import { Prng } from "../../src/base/prng.ts";
import {
  compilePolicy,
  loadPolicy,
  type PolicyOptions,
} from "../../src/policy/engine.ts";
import { formatPolicy } from "../../src/policy/format.ts";
import { lint } from "../../src/policy/lint.ts";
import { MAX_FILES, memoryLoader } from "../../src/policy/load.ts";
import type { CallContext } from "../../src/policy/types.ts";
import { anyFile } from "./generate.ts";

function load(
  files: Readonly<Record<string, string>> | string,
  options: PolicyOptions = {},
) {
  const all = typeof files === "string" ? { main: files } : files;
  return loadPolicy("main", memoryLoader(all), options);
}

const problems = (files: Readonly<Record<string, string>> | string) =>
  load(files).diagnostics.map(({ code, message, hint }) => ({
    code,
    message,
    hint,
  }));

const inWhen = (condition: string) =>
  problems(`rule r { when ${condition} allow }`);

const CALL: CallContext = {
  server: "s",
  tool: "t",
  toolEffect: "read",
  args: {},
  principal: "p",
  session: "s",
  taint: "trusted",
  now: 0,
  labels: {},
};

describe("the type checker", () => {
  it.each([
    ["tool", "a condition is true or false, and this is a string"],
    ["not tool", "what follows not is true or false, and this is a string"],
    [
      "tainted and 3",
      "each side of and is true or false, and this is a number",
    ],
    ["tool == 3", "== never holds between a string and a number"],
    ["tool == null", "== never holds between a string and null"],
    ['tool < "b"', "< does not compare a string with a string"],
    ["args.t < 30s", "< does not compare a value with a duration"],
    ["args.t == 30s", "== never holds between a value and a duration"],
    ["1m < 1MB", "< does not compare a duration with a size"],
    ["1m + 1MB > 1m", "+ does not take a duration and a size"],
    ["1m * 1m > 1m", "* does not take a duration and a duration"],
    ["time > 5", "> does not compare a time of day with a number"],
    ["size(args.x) > 5", "> does not compare a size with a number"],
    ['tool in "abc"', "in looks through a list, and this is a string"],
    ["tool in [1, 2]", "in never holds between a string and a number"],
    ['tool in ["a", 2]', "the list starts with a string, and this is a number"],
    ["args == labels", "maps are compared field by field"],
    ['tool.name == "a"', "a string has no field name"],
    ['labels[0] == "a"', "a map has no numbered items"],
    [
      '["/a"] within "/a"',
      "the left side of within is a string, and this is a list of strings",
    ],
    ["tool within [1]", "a root is a string"],
    [
      'tool within "a/../.."',
      'the root "a/../.." climbs above where it starts',
    ],
    ["tool within []", "there are no roots in the list"],
    [
      "tool matches args.p",
      "the right side of matches is a pattern or a list of patterns, written out",
    ],
    [
      'tool ~ "("',
      '"(": a ( that is never closed, at character 1 of the pattern',
    ],
    [
      'tool matches ["a", "["]',
      '"[": a [ that is never closed, at character 1 of the pattern',
    ],
    ["has(tool)", "has takes one field, as in has(args.x)"],
    ["has(args)", "has takes one field, as in has(args.x)"],
    ['lower(tool, tool) == "a"', "lower takes 1 argument, not 2"],
    [
      "count(tool) == 1",
      "the argument of count is a list or a map, and this is a string",
    ],
    [
      'starts_with(tool, ["a"])',
      "starts_with compares a string with a list of strings",
    ],
    [
      '(tool ?? "a") == "a"',
      "?? takes a field that may be missing, such as args.limit",
    ],
    ["(args.t ?? 1s) > 1s", "the two sides of ?? are a value and a duration"],
    ["any(tool in args.l, true)", "tool names a part of every call"],
    ["any(i in args.l, any(i in args.m, true))", "i is already defined"],
    [
      "any(i in tool, true)",
      "what is searched is a list, and this is a string",
    ],
    ['effect == "raed"', '"raed" is never the value here'],
    ['weekday in ["mon", "tues"]', '"tues" is never the value here'],
    ['type(args.x) != "object"', '"object" is never the value here'],
  ])("refuses %s", (condition, message) => {
    expect(inWhen(condition).map((item) => item.message)).toEqual([message]);
  });

  it.each([
    ['tol == "a"', "did you mean tool?"],
    ['path within "/a"', "an argument of the call is args.path"],
    ['hots(args.url) == "a"', "did you mean host?"],
    [
      "args.t < 30s",
      "JSON has no units; if args.t is in seconds, write args.t * 1s",
    ],
    ['effect == "wriet"', "did you mean write?"],
    ["count(args.l)-count(args.m) > 1", undefined],
    [
      "size(args.l) > 3",
      "size is in bytes, as in size(x) < 64KB; count(x) is the number of items",
    ],
  ])("explains what is wrong with %s", (condition, hint) => {
    expect(inWhen(condition)[0]?.hint).toBe(hint);
  });

  it("tells a name with a hyphen from a subtraction", () => {
    const [problem] = problems(
      `let total = 5 let used = 3 rule r { when total-used > 1 allow }`,
    );
    expect(problem).toMatchObject({
      message: "nothing is named total-used",
      hint: "a name may hold a minus sign; to subtract, put spaces around it",
    });
  });

  it("reports the errors of every rule, and one error for a broken let once", () => {
    const text = `
let bad = 3 +
let also = nothing
rule a { when bad > 3 and also allow }
rule b { when tool == 3 allow }
rule b { when labels.x > 3 deny limit 3 per 1m by tool }
default allow
default deny`;
    expect(problems(text).map((item) => item.code)).toEqual([
      "syntax",
      "unknown-name",
      "type",
      "duplicate",
      "type",
      "useless-obligation",
      "duplicate",
    ]);
  });

  it("refuses obligations that make no sense", () => {
    const codes = (obligation: string) =>
      problems(`rule r { allow ${obligation} }`).map((item) => item.code);
    expect(codes("limit 0 per 1m by tool")).toEqual(["bad-value"]);
    expect(codes("limit 1.5 per 1m by tool")).toEqual(["bad-value"]);
    expect(codes("limit 5 per 0s by tool")).toEqual(["bad-value"]);
    expect(codes(`budget "x" tool max 5`)).toEqual(["type"]);
    expect(codes(`redact "("`)).toEqual(["bad-pattern"]);
    expect(codes("timeout 0s")).toEqual(["bad-value"]);
  });

  it("refuses a let that is used above its place", () => {
    expect(problems(`let a = b let b = true rule r { when a allow }`)).toEqual([
      {
        code: "unknown-name",
        message: "b is defined below its first use",
        hint: "move the let up",
      },
    ]);
  });

  it("bounds a chain of lets the way it bounds nesting", () => {
    const chain = (length: number): string =>
      [
        "let a0 = tainted",
        ...Array.from(
          { length },
          (_, index) => `let a${index + 1} = not a${index}`,
        ),
        `rule r { when a${length} allow }`,
      ].join("\n");
    expect(load(chain(200)).ok).toBe(true);
    expect(problems(chain(20_000))[0]?.code).toBe("too-deep");
  });

  it("does not multiply out lists that share their parts", () => {
    const lines = ['let a0 = ["x"]'];
    for (let index = 1; index < 60; index += 1) {
      lines.push(`let a${index} = [a${index - 1}, a${index - 1}]`);
    }
    lines.push("rule r { when args.x in a59 allow }");
    const policy = compilePolicy(lines.join("\n"), { maxSteps: 100_000 });
    expect(policy.evaluate({ ...CALL, args: { x: [["y"]] } }).effect).toBe(
      "deny",
    );
  });

  it("throws with every error for a policy that has to be good", () => {
    let caught: unknown;
    try {
      compilePolicy(`rule a { when tol allow }\nrule b { when 3 allow }`);
    } catch (error) {
      caught = error;
    }
    expect(isGauntletError(caught, "invalid-config")).toBe(true);
    expect(String(caught)).toContain("policy:1:15");
    expect(String(caught)).toContain("policy:2:15");
  });
});

describe("any tree the grammar can write", () => {
  it("gets diagnostics or a policy, and never an exception", () => {
    let loaded = 0;
    for (let seed = 0; seed < 3000; seed += 1) {
      const text = formatPolicy(anyFile(new Prng(`check/${seed}`)));
      const result = load(text);
      if (!result.ok) {
        expect(result.diagnostics.length, `seed ${seed}`).toBeGreaterThan(0);
        continue;
      }
      loaded += 1;
      lint(result.policy);
      result.policy.explain(CALL);
    }
    expect(loaded).toBeGreaterThan(300);
  });

  it("is checked in time for a file as long as a file may be", () => {
    const fill = (line: (index: number) => string): string => {
      const lines: string[] = [];
      for (let size = 0; size < 900_000; size += 1) {
        const next = line(lines.length);
        lines.push(next);
        size += next.length;
      }
      return lines.join("\n");
    };
    for (const text of [
      fill((index) => `let n${index} = m${index}`),
      fill((index) => `rule n${index} { when has(args.x${index}) deny }`),
      fill((index) => `rule n${index} { allow } # note`),
      `test "t" { call { args: {${fill((index) => `k${index}: 1,`)}} } expect deny }`,
      `rule r { when tool in [${fill((index) => `"t${index}",`)}] allow }`,
    ]) {
      const result = load(text);
      if (result.ok) lint(result.policy);
    }
  }, 20_000);
});

describe("include", () => {
  it("puts the rules and lets of the file in its place", () => {
    const result = load({
      main: `include "lib/a" rule z { when open allow }`,
      "lib/a": `include "b" rule a { when closed deny }`,
      "lib/b": `let open = effect == "read" let closed = not open`,
    });
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    expect(result.policy.compiled.rules.map((rule) => rule.name)).toEqual([
      "a",
      "z",
    ]);
    expect(result.policy.evaluate(CALL).rule).toBe("z");
  });

  it("names the whole cycle", () => {
    const files = { main: `include "a"`, a: `include "b"`, b: `include "a"` };
    expect(problems(files)).toEqual([
      {
        code: "include-cycle",
        message: "the include comes back to itself: a -> b -> a",
        hint: undefined,
      },
    ]);
    expect(problems(`include "main"`)[0]?.code).toBe("include-cycle");
  });

  it("takes a file once when two others include it", () => {
    const files = {
      main: `include "a" include "b" rule r { when x allow }`,
      a: `include "base"`,
      b: `include "base"`,
      base: `let x = true`,
    };
    expect(problems(files)).toEqual([]);
  });

  it("places an error in the file it is in", () => {
    const result = load({ main: `include "a"\n`, a: `\nrule r { alow }` });
    expect(result.diagnostics).toMatchObject([
      { file: "a", position: { line: 2, column: 10 } },
    ]);
  });

  it("leaves the name, the default, and the tests to the outer file", () => {
    const codes = problems({
      main: `include "a"`,
      a: `policy "x" default allow`,
    }).map((item) => item.code);
    expect(codes).toEqual(["not-in-include", "not-in-include"]);
    const inner = load({
      main: `include "a" rule rest { deny }`,
      a: `rule r { allow } test "t" { call { tool: "t" } expect allow }`,
    });
    expect(inner.ok && inner.policy.compiled.program.tests).toEqual([]);
  });

  it("stops at a number of files", () => {
    const files: Record<string, string> = { main: `include "f0"` };
    for (let index = 0; index < MAX_FILES + 5; index += 1) {
      files[`f${index}`] = `include "f${index + 1}"`;
    }
    expect(problems(files)[0]?.message).toBe(
      `a policy has at most ${MAX_FILES} files`,
    );
  });

  it("reports a file that is not there at the include", () => {
    expect(problems(`include "gone"`)).toEqual([
      { code: "include", message: "there is no file gone", hint: undefined },
    ]);
  });
});

describe("the digest", () => {
  const digest = (text: string, includes: Record<string, string> = {}) =>
    compilePolicy(text, { includes }).digest;
  const base = `policy "p" let r = ["/a"] rule x { when args.p within r and args.t * 1s < 60s allow }`;

  it("stays the same when only the writing changes", () => {
    for (const same of [
      `# note\npolicy "p"\nlet r = ["/a"]\n\nrule x {\n  when args["p"] within r\n    and args.t * 1s < 1m\n  allow\n}`,
      base.replaceAll(/\br\b/g, "roots"),
      `${base} let unused = 5`,
      `${base} default deny`,
      `${base} test "t" { call { tool: "t" } expect deny }`,
    ]) {
      expect(digest(same), same).toBe(digest(base));
    }
  });

  it("does not depend on which file a rule comes from", () => {
    const split = digest(base.replace(`let r = ["/a"]`, `include "lib"`), {
      lib: `let r = ["/a"]`,
    });
    expect(split).toBe(digest(base));
  });

  it("changes with anything that can change a decision", () => {
    const others = [
      base.replace("/a", "/b"),
      base.replace("60s", "61s"),
      base.replace("<", "<="),
      base.replace("allow", "ask"),
      base.replace("allow", `allow "why"`),
      base.replace("allow", "allow limit 1 per 1s by tool"),
      base.replace("rule x", "rule y"),
      base.replace("within r", "within r ignoring case"),
      base.replace(" and ", " or "),
      `${base} default allow`,
      `${base} default deny "why"`,
      `${base} rule z { deny }`,
    ];
    const all = new Set([digest(base), ...others.map((text) => digest(text))]);
    expect(all.size).toBe(others.length + 1);
  });

  it("is in every decision", () => {
    const policy = compilePolicy(base);
    expect(policy.evaluate(CALL).policy).toBe(policy.digest);
    expect(policy.digest).toMatch(/^[0-9a-f]{64}$/);
  });
});
