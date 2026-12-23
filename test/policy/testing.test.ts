import { describe, expect, it } from "vitest";
import { diffPolicies } from "../../src/policy/diff.ts";
import { compilePolicy, loadTests } from "../../src/policy/engine.ts";
import { memoryLoader } from "../../src/policy/load.ts";
import { runTests } from "../../src/policy/testing.ts";
import type { CallContext } from "../../src/policy/types.ts";

const RULES = `
rule read { when effect == "read" allow }
rule secret { when has(args.path) and args.path matches "**/.env" deny }
rule write { when effect == "write" ask }
default deny
`;
const test = (call: string, expected: string): string =>
  `test "${expected}" { call { tool: "t" ${call} } expect ${expected} }\n`;

const run = (tests: string) => runTests(compilePolicy(RULES + tests));

describe("policy tests", () => {
  it("say which rule was expected and which one decided", () => {
    const report = run(
      test(`effect: "read"`, "allow by secret") +
        test(`effect: "read"`, "deny") +
        test(`effect: "read"`, "allow by read") +
        test("", "deny by default"),
    );
    expect(report.failed).toBe(2);
    expect(report.results.map((item) => [item.ok, item.decision.rule])).toEqual(
      [
        [false, "read"],
        [false, "read"],
        [true, "read"],
        [true, undefined],
      ],
    );
    expect(report.results[1]?.position.line).toBe(7);
    // Mutants are judged by tests that pass, and these do not.
    expect(report.mutation).toBeUndefined();
  });

  it("run at noon on a Monday unless the call says when", () => {
    const text = (at: string) => `
rule r { when weekday == "mon" and time == 12:00 allow }
test "t" { call { tool: "t" ${at} } expect allow }`;
    expect(runTests(compilePolicy(text(""))).failed).toBe(0);
    const sunday = text(`at: "2024-01-07T12:00Z"`);
    expect(runTests(compilePolicy(sunday)).failed).toBe(1);
  });

  it("list the rules that no test makes match", () => {
    const report = run(
      test(`effect: "read"`, "allow by read") +
        test(`effect: "read" args: { path: "/a/.env" }`, "deny by secret"),
    );
    expect(report.uncovered).toEqual(["write"]);
    expect(report.coverage).toEqual([
      { rule: "read", matched: 2, decided: 1 },
      { rule: "secret", matched: 1, decided: 1 },
      { rule: "write", matched: 0, decided: 0 },
    ]);
  });

  it("report each change to a rule that they do not notice", () => {
    const loose = run(
      test(`effect: "read"`, "allow") +
        test(`effect: "write" args: { path: "/a/.env" }`, "deny") +
        test("", "deny"),
    );
    expect(loose.failed).toBe(0);
    expect(loose.mutation).toEqual({
      total: 7,
      survivors: [
        { rule: "write", change: "dropped" },
        { rule: "write", change: "ask turned into allow" },
      ],
    });
    const tight = run(
      test(`effect: "read"`, "allow by read") +
        test(`effect: "write" args: { path: "/a/.env" }`, "deny by secret") +
        test(`effect: "write"`, "ask by write") +
        test("", "deny by default"),
    );
    expect(tight.mutation?.survivors).toEqual([]);
  });

  it("count a mutant as alive when dropping the rule changes only who decides", () => {
    const report = runTests(
      compilePolicy(`
rule never { when effect == "spend" deny }
default deny
test "t" { call { tool: "t" effect: "spend" } expect deny }`),
    );
    expect(report.mutation?.survivors).toEqual([
      { rule: "never", change: "dropped" },
      { rule: "default", change: "deny turned into allow" },
    ]);
  });

  it("refuse a call that is not one", () => {
    const codes = (fields: string) => {
      const files = {
        main: `test "t" { call { ${fields} } expect deny by gone }`,
      };
      const policy = compilePolicy("rule r { deny }");
      const found = loadTests("main", memoryLoader(files), policy);
      return found.diagnostics.map((item) => item.message);
    };
    const gone = "there is no rule gone";
    expect(codes(`tool: "t" tol: 1`)).toContain("a call has no tol");
    expect(codes(`tool: "t" tool: "u"`)).toContain("tool is there twice");
    expect(codes(`effect: "read"`)).toContain("the call: tool is a string");
    expect(codes(`tool: "t" effect: "raed"`)).toEqual([
      "effect is one of read, write, destructive, spend, unknown",
      gone,
    ]);
    expect(codes(`tool: "t" tainted: "yes"`)).toContain(
      "tainted is true or false",
    );
    expect(codes(`tool: "t" at: "today"`)).toContain(
      "at is a time in UTC, such as 2024-01-31T09:30Z",
    );
    expect(codes(`tool: "t" args: [1]`)).toContain(
      "the call: args is an object",
    );
    expect(codes(`tool: "t" labels: { a: 1 }`)).toContain(
      "the call: the label a is a string",
    );
  });

  it("live in a file of their own, which holds nothing else", () => {
    const policy = compilePolicy(RULES);
    const good = loadTests(
      "main",
      memoryLoader({ main: test(`effect: "read"`, "allow by read") }),
      policy,
    );
    expect(good.diagnostics).toEqual([]);
    expect(runTests(policy, good.tests).failed).toBe(0);
    const bad = loadTests(
      "main",
      memoryLoader({ main: "rule r { allow }" }),
      policy,
    );
    expect(bad.diagnostics.map((item) => item.code)).toEqual(["only-tests"]);
  });
});

describe("diffPolicies", () => {
  const call = (n: number): CallContext => ({
    server: "s",
    tool: "t",
    toolEffect: "read",
    args: { n },
    principal: "p",
    session: "s",
    taint: "trusted",
    now: 0,
    labels: {},
  });
  const before = compilePolicy(`
rule low { when args.n < 10 allow "ok" }
rule high { when args.n > 100 deny }
rule mid { when args.n in [50, 51] ask }
rule limited { when args.n == 60 allow limit 1 per 1s by tool }`);

  it("shows each decision that changes, and which way", () => {
    const after = compilePolicy(`
rule low { when args.n < 5 allow "a new wording" }
rule huge { when args.n > 100 deny }
rule mid { when args.n in [50, 51] allow }
rule limited { when args.n == 60 allow limit 2 per 1s by tool }`);
    const calls = [1, 7, 50, 60, 101, 20].map(call);
    const diff = diffPolicies(before, after, calls);
    expect(diff).toMatchObject({
      calls: 6,
      stricter: 1,
      looser: 1,
      other: 2,
      omitted: 0,
    });
    expect(
      diff.changes.map((item) => [item.index, item.direction, item.changed]),
    ).toEqual([
      [1, "stricter", ["effect", "rule"]],
      [2, "looser", ["effect"]],
      [3, "same", ["obligations"]],
      [4, "same", ["rule"]],
    ]);
  });

  it("counts what it leaves out of a long list", () => {
    const none = compilePolicy("default ask");
    const calls = Array.from({ length: 30 }, () => call(1));
    const diff = diffPolicies(before, none, calls, 10);
    expect(diff.changes).toHaveLength(10);
    expect(diff).toMatchObject({ stricter: 30, omitted: 20 });
  });
});
