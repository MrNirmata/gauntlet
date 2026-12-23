import { describe, expect, it } from "vitest";
import { Prng } from "../../src/base/prng.ts";
import type { RuleItem } from "../../src/policy/ast.ts";
import { compilePolicy } from "../../src/policy/engine.ts";
import { formatPolicy } from "../../src/policy/format.ts";
import { type InventoryTool, lint } from "../../src/policy/lint.ts";
import { anyCall, typedFile } from "./generate.ts";

const TOOLS: readonly InventoryTool[] = [
  { name: "read_file", effect: "read" },
  { name: "write_file", effect: "write" },
  { name: "drop_table", effect: "destructive" },
  { name: "mystery" },
];

const codes = (text: string, tools?: readonly InventoryTool[]) =>
  lint(compilePolicy(text), tools).map((item) => item.code);
const messages = (text: string, tools?: readonly InventoryTool[]) =>
  lint(compilePolicy(text), tools).map((item) => item.message);
const whenDeny = (condition: string) =>
  codes(`rule r { when has(args.gate) and ${condition} deny }`);

describe("a condition that can never hold", () => {
  it.each([
    `args.n > 5 and args.n < 3`,
    `args.n > 5 and 5 > args.n`,
    `args.n > 5 and args.n <= 5`,
    `args.n >= 5 and args.n <= 5 and args.n != 5`,
    `args.n == 5 and args.n > 5`,
    `not (args.n < 5) and not (args.n >= 5)`,
    `args.n == "a" and args.n > 5`,
    `args.s == "a" and args.s == "b"`,
    `args.s in ["a", "b"] and not args.s in ["b", "a", "c"]`,
    `args.s in ["ab", "cd"] and args.s matches "x*"`,
    `args.s ~ "a" and args.s > 3`,
    `count(args.l) > 2 and count(args.l) < 3`,
    `size(args.l) < 0B`,
    `time > 09:00 and time < 09:01`,
    `time > 23:59`,
    `effect == "read" and effect == "write"`,
    `effect != "read" and effect != "write" and effect != "destructive" and effect != "spend" and effect != "unknown"`,
    `tainted and not tainted`,
    `args.a.b == 1 and args.a["b"] == 2`,
    `not has(args.x) and args.x == "a"`,
    `not has(args.x) and has(args.x.y)`,
    `args.p within "/a" and not args.p within "/a"`,
    `(tainted or args.n > 5) and not tainted and args.n < 3`,
  ])("is found in %s", (condition) => {
    expect(whenDeny(condition)).toEqual(["never-matches"]);
  });

  it.each([
    `args.n > 5 and args.n < 6`,
    `args.n >= 5 and args.n <= 5`,
    `args.n > 5 and args.m < 3`,
    `count(args.l) > 2 and count(args.l) < 4`,
    `time > 09:00 and time < 09:02`,
    `args.s matches "a*" and args.s matches "*b"`,
    `args.s in ["ab", "cd"] and args.s matches "a*"`,
    `args.x != "a" and args.x != "b"`,
    `effect != "read" and effect != "write"`,
    `any(i in args.l, i == "a") and any(i in args.l, i == "b")`,
    `(args.x ?? "a") == "a" and not has(args.x)`,
    `args.p within "/a" and not args.p within "/a/b"`,
  ])("is not claimed of %s", (condition) => {
    expect(whenDeny(condition)).toEqual([]);
  });

  it("sees through lets", () => {
    const text = `
let n = args.count
let big = n > 100
rule r { when big and args.count < 50 ask }`;
    expect(messages(text)).toEqual([
      "rule r can never match: n > 100 and args.count < 50 cannot hold together",
    ]);
  });

  it("points at a dead part of a condition that can hold", () => {
    const text = `rule r { when tainted or (args.n > 5 and args.n < 3) ask }`;
    expect(messages(text)).toEqual([
      "this part can never hold: args.n > 5 and args.n < 3 cannot hold together",
    ]);
  });

  it("says nothing about a condition too large to go through", () => {
    const parts = Array.from(
      { length: 20 },
      (_, index) => `(args.a${index} == 1 or args.b${index} == 1)`,
    );
    expect(
      whenDeny(`${parts.join(" and ")} and tainted and not tainted`),
    ).toEqual([]);
  });

  it("is a proof: no random call makes such a rule match", () => {
    let dead = 0;
    let always = 0;
    for (let seed = 0; seed < 4000; seed += 1) {
      const prng = new Prng(`lint/${seed}`);
      const file = typedFile(prng);
      const text = formatPolicy(file);
      const policy = compilePolicy(text);
      const found = lint(policy);
      const named = (code: string) =>
        found
          .filter((item) => item.code === code)
          .map((item) => /rule (r\d)/.exec(item.message)?.[1]);
      const never = named("never-matches");
      const ever = [...named("always-matches"), ...named("allows-everything")];
      const shadowed = found
        .filter((item) => item.code === "shadowed")
        .map((item) => /that rule (r\d)/.exec(item.message)?.[1]);
      dead += never.length;
      always += ever.length + shadowed.length;
      const rules = file.items.filter(
        (item): item is RuleItem => item.kind === "rule",
      );
      for (let round = 0; round < 25; round += 1) {
        const { decision, rules: outcomes } = policy.explain(anyCall(prng));
        for (const [index, { rule, outcome }] of outcomes.entries()) {
          const where = `seed ${seed}: ${rule}\n${text}`;
          if (never.includes(rule)) expect(outcome, where).not.toBe("held");
          if (ever.includes(rule)) expect(outcome, where).not.toBe("not");
          if (shadowed.includes(rule) && outcome === "held") {
            expect(rules[index]?.effect.effect).not.toBe("deny");
            expect(decision.effect, where).toBe("deny");
          }
        }
      }
    }
    // The generator writes enough of both for the check to mean something.
    expect(dead).toBeGreaterThan(200);
    expect(always).toBeGreaterThan(200);
  });
});

describe("rules that do more than they say", () => {
  it("finds an allow with no condition, or with one that is never false", () => {
    expect(codes(`rule r { allow limit 1 per 1s by tool }`)).toEqual([
      "allows-everything",
    ]);
    expect(
      messages(
        `rule r { when tool != "a" or tool != "b" allow limit 1 per 1s by tool }`,
      ),
    ).toEqual([
      'the condition of rule r is never false: one of tool != "a" and tool != "b" always holds',
    ]);
    expect(codes(`rule r { when tool != "a" or tool != "b" deny }`)).toEqual([
      "always-matches",
    ]);
  });

  it("finds rules behind a deny, one by one and together", () => {
    const text = `
rule a { when effect == "write" and args.n > 5 ask }
rule b { when effect == "write" deny }`;
    expect(messages(text)).toEqual([
      "every call that rule a matches is denied by rule b",
    ]);
    const split = `
rule a { when args.n > 5 ask }
rule b { when args.n > 5 and tainted deny }
rule c { when args.n > 3 and not tainted deny }`;
    expect(messages(split)).toEqual([
      "every call that rule a matches is denied by one of the deny rules",
    ]);
    expect(codes(split.replace("args.n > 3", "args.n > 6"))).toEqual([]);
  });

  it("finds a deny rule that stops every call without an argument", () => {
    const found = lint(
      compilePolicy(
        `rule r { when args.path matches "**/.env" deny } default allow`,
      ),
    );
    expect(found).toMatchObject([
      {
        code: "denies-without-argument",
        message: "rule r denies every call that has no args.path, to any tool",
        hint: "start the condition with has(args.path) and, or name the tool",
      },
    ]);
    for (const guarded of [
      `has(args.path) and args.path matches "**/.env"`,
      `tool == "read" and args.path matches "**/.env"`,
      `(args.path ?? "") matches "**/.env"`,
      `labels.env == "prod"`,
    ]) {
      expect(codes(`rule r { when ${guarded} deny }`), guarded).toEqual([]);
    }
  });

  it("finds an allow on a risky effect with no limit, when that is known", () => {
    const rule = (when: string, more = "") =>
      `rule r { when ${when} allow ${more} }`;
    expect(messages(rule(`effect != "read"`))).toEqual([
      "rule r allows tools whose effect is destructive or spend or unknown with no limit",
    ]);
    expect(codes(rule(`effect in ["read", "write"]`))).toEqual([]);
    expect(codes(rule(`effect != "read"`, "limit 1 per 1h by tool"))).toEqual(
      [],
    );
    expect(codes(rule(`effect != "read"`, `budget "x" 1 max 5`))).toEqual([]);
    // Without an inventory the effect of the tool is not known.
    expect(codes(rule(`tool == "drop_table"`))).toEqual([]);
    expect(messages(rule(`tool == "drop_table"`), TOOLS)).toEqual([
      "rule r allows drop_table (destructive) with no limit",
    ]);
    expect(messages(rule(`principal == "root"`), TOOLS)).toEqual([
      "rule r allows drop_table (destructive), mystery (unknown) with no limit",
    ]);
    expect(codes(rule(`tool matches "read_*"`), TOOLS)).toEqual([]);
  });
});

describe("names", () => {
  it("finds lets that nothing uses, and those only such a let uses", () => {
    const text = `
let a = ["/x"]
let b = args.p within a
let c = 1
rule r { when tainted ask budget "x" c max 5 }`;
    expect(messages(text)).toEqual(["nothing uses a", "nothing uses b"]);
  });

  it("does not blame an included file for what this policy leaves out", () => {
    const policy = compilePolicy(`include "lib" rule r { when tainted ask }`, {
      includes: { lib: "let a = 1" },
    });
    expect(lint(policy)).toEqual([]);
  });

  it("finds tools that the inventory does not have", () => {
    const text = `
let writers = ["write_file", "wriet_file"]
rule a { when tool in writers ask }
rule b { when tool matches ["read_*", "http_*"] ask }
rule c { when not tool == "red_file" ask }`;
    const found = lint(compilePolicy(text), TOOLS);
    expect(found.map((item) => [item.message, item.hint])).toEqual([
      ['no tool in the inventory matches "http_*"', undefined],
      [
        'no tool in the inventory is named "red_file"',
        "did you mean read_file?",
      ],
    ]);
    expect(lint(compilePolicy(text))).toEqual([]);
  });
});

describe("patterns that take more than they seem to", () => {
  const allow = (when: string) =>
    messages(`rule r { when ${when} allow limit 1 per 1s by tool }`);

  it("shows a path that gets out of a glob", () => {
    expect(allow(`args.path matches "/srv/work/**"`)).toEqual([
      '"/srv/work/**" also matches /srv/work/../../etc/passwd, which is /etc/passwd',
    ]);
    expect(allow(`args.path matches "/srv/work/*"`)).toEqual([
      '"/srv/work/*" also matches /srv/work/.., which is /srv',
    ]);
    expect(allow(`args.path matches "/srv/work/*.txt"`)).toEqual([]);
    expect(allow(`clean_path(args.path) matches "/srv/work/**"`)).toEqual([]);
    expect(
      allow(
        `args.path matches "/srv/work/**" and args.path within "/srv/work"`,
      ),
    ).toEqual([]);
  });

  it("shows a URL that gets off a host", () => {
    expect(allow(`args.url matches "https://example.com*"`)).toEqual([
      '"https://example.com*" also matches https://example.com.evil.test?, which is on the host example.com.evil.test',
    ]);
    expect(allow(`args.url matches "https://*.example.com/**"`)).toEqual([
      '"https://*.example.com/**" also matches https://evil.test?.example.com/, which is on the host evil.test',
    ]);
    expect(allow(`args.url matches "https://example.com/**"`)).toEqual([]);
    expect(allow(`args.url matches "https://**"`)).toEqual([]);
  });

  it("points at a regular expression with no anchor", () => {
    expect(allow(`args.branch ~ "feature/[a-z]+"`)).toHaveLength(1);
    expect(allow(`args.branch ~ "feature/[^/]+"`)).toHaveLength(1);
    expect(allow(`args.branch ~ "^feature/[a-z]+$"`)).toEqual([]);
    expect(
      codes(`rule r { when has(args.b) and args.b ~ "secret" deny }`),
    ).toEqual([]);
  });
});
