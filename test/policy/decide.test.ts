import { describe, expect, it } from "vitest";
import type { Json } from "../../src/base/json.ts";
import { Prng } from "../../src/base/prng.ts";
import type { PolicyFile } from "../../src/policy/ast.ts";
import { compilePolicy } from "../../src/policy/engine.ts";
import { formatPolicy } from "../../src/policy/format.ts";
import type { CallContext, Decision, Effect } from "../../src/policy/types.ts";
import { anyCall, typedFile } from "./generate.ts";
import { decideNaively } from "./reference.ts";

const CALL: CallContext = {
  server: "files",
  tool: "read_file",
  toolEffect: "read",
  args: {},
  principal: "ana",
  session: "s1",
  taint: "trusted",
  now: Date.UTC(2024, 0, 1, 12),
  labels: {},
};

const call = (args: CallContext["args"]): CallContext => ({ ...CALL, args });

const LEVEL: Readonly<Record<Effect, number>> = { allow: 0, ask: 1, deny: 2 };

// What a condition comes to, seen from outside: an allow and a deny rule on
// the same condition tell the three values apart.
function truthOf(
  condition: string,
  context: CallContext = CALL,
): "true" | "false" | "undecided" {
  const allow = compilePolicy(
    `rule r { when ${condition} allow } default ask`,
  ).evaluate(context);
  const deny = compilePolicy(
    `rule r { when ${condition} deny } default allow`,
  ).evaluate(context);
  if (allow.effect === "allow") {
    expect(deny.effect).toBe("deny");
    return "true";
  }
  return deny.effect === "deny" ? "undecided" : "false";
}

describe("against a second implementation", () => {
  it("decides random policies and calls the same way", () => {
    const seen = new Map<string, number>();
    for (let seed = 0; seed < 1500; seed += 1) {
      const prng = new Prng(seed);
      const file = typedFile(prng);
      const text = formatPolicy(file);
      const policy = compilePolicy(text);
      for (let round = 0; round < 20; round += 1) {
        const context = anyCall(prng);
        const got = policy.evaluate(context);
        const want = decideNaively(file, context);
        const limits: string[] = [];
        const budgets: Record<string, [number, number]> = {};
        for (const item of got.obligations) {
          if (item.kind === "limit") limits.push(item.rule);
          if (item.kind === "budget") {
            budgets[item.name] = [item.amount, item.max];
          }
        }
        expect(
          {
            effect: got.effect,
            rule: got.rule,
            matched: got.matched,
            limits,
            budgets,
          },
          `seed ${seed}, round ${round}\n${text}${JSON.stringify(context)}\n${got.reason}`,
        ).toEqual(want);
        const kind = `${got.effect} ${got.reason.includes("could not be decided")}`;
        seen.set(kind, (seen.get(kind) ?? 0) + 1);
      }
    }
    // The generator reaches every kind of outcome, each a good many times.
    for (const effect of ["ask", "deny"]) {
      for (const undecided of [true, false]) {
        expect(seen.get(`${effect} ${undecided}`) ?? 0).toBeGreaterThan(300);
      }
    }
    expect(seen.get("allow false") ?? 0).toBeGreaterThan(300);
  });
});

describe("a let that holds a quantifier", () => {
  const LETS = `
let wild = any(j in args.modes, j == "x")
let deep = all(k in args.modes, any(m in args.modes, m == k) and (wild or k != "y"))
let deeper = any(n in args.modes, deep and n == "x")`;
  const args = { list: ["a", "b"], modes: ["x", "z"] };

  // The item is the second operand, so the let runs before it is read.
  it.each([
    ['any(i in args.list, wild and i == "a")', "allow"],
    ['any(i in args.list, wild and i == "b")', "allow"],
    ['any(i in args.list, wild and i == "x")', "deny"],
    ['all(i in args.list, wild and i in ["a", "b"])', "allow"],
    ['any(i in args.list, deep and i == "a")', "allow"],
    ['any(i in args.list, deeper and i == "a")', "allow"],
    ['any(i in args.list, deeper and i in ["x", "z"])', "deny"],
    [
      'any(i in args.list, any(h in args.list, deeper and h == "a" and i == "b"))',
      "allow",
    ],
  ])("leaves the item of %s alone", (condition, effect) => {
    const rule = `rule r { when ${condition} allow }`;
    expect(compilePolicy(LETS + rule).evaluate(call(args)).effect).toBe(effect);
    // The same when the let has been worked out before.
    const first = `rule first { when wild and deep and deeper and tool == "" deny }`;
    const warm = compilePolicy(LETS + first + rule);
    expect(warm.evaluate(call(args)).effect).toBe(effect);
  });

  it("does not let a denied item through", () => {
    const policy = compilePolicy(`
let wild = any(j in args.modes, j == "safe")
rule no-key { when any(p in args.paths, wild and p == "/key") deny }
default allow`);
    const context = call({ paths: ["/key"], modes: ["safe"] });
    expect(policy.evaluate(context)).toMatchObject({
      effect: "deny",
      rule: "no-key",
    });
  });
});

function strictEnough(strict: Decision, loose: Decision): string | undefined {
  if (LEVEL[strict.effect] < LEVEL[loose.effect]) return "effect";
  if (strict.effect === "deny") return undefined;
  for (const item of loose.obligations) {
    const covered = strict.obligations.some((other) => {
      if (item.kind === "limit" && other.kind === "limit") {
        return item.rule === other.rule;
      }
      return (
        item.kind === "budget" &&
        other.kind === "budget" &&
        other.name === item.name &&
        other.amount >= item.amount &&
        other.max <= item.max
      );
    });
    if (!covered) return JSON.stringify(item);
  }
  return undefined;
}

describe("an undecided rule", () => {
  it("is at least as strict as if its condition had been true, and as false", () => {
    let undecided = 0;
    for (let seed = 0; seed < 1200; seed += 1) {
      const prng = new Prng(`strict/${seed}`);
      const file = typedFile(prng);
      const text = formatPolicy(file);
      const policy = compilePolicy(text);
      const settled = (name: string, value: boolean) => {
        const items = file.items.map((item) =>
          item.kind === "rule" && item.name === name && item.when
            ? {
                ...item,
                when: {
                  ...item.when,
                  condition: { kind: "bool" as const, value, span: item.span },
                },
              }
            : item,
        );
        const changed: PolicyFile = { items, dangling: [] };
        return compilePolicy(formatPolicy(changed));
      };
      for (let round = 0; round < 6; round += 1) {
        const context = anyCall(prng);
        const { decision, rules } = policy.explain(context);
        for (const rule of rules) {
          if (rule.outcome !== "undecided") continue;
          undecided += 1;
          for (const value of [true, false]) {
            const other = settled(rule.rule, value).evaluate(context);
            expect(
              strictEnough(decision, other),
              `seed ${seed}: ${rule.rule} as ${value}\n${text}${JSON.stringify(context)}`,
            ).toBeUndefined();
          }
        }
      }
    }
    expect(undecided).toBeGreaterThan(1000);
  });

  it("denies when it is a deny rule, and says what is missing", () => {
    const policy = compilePolicy(
      `rule no-env { when args.path matches "**/.env" deny } default allow`,
    );
    expect(policy.evaluate(call({}))).toMatchObject({
      effect: "deny",
      rule: "no-env",
      matched: [],
      reason: "rule no-env could not be decided: args.path is missing",
    });
    expect(policy.evaluate(call({ path: ["/a/.env"] }))).toMatchObject({
      effect: "deny",
      reason:
        "rule no-env could not be decided: args.path is a list, where a string is needed",
    });
    expect(policy.evaluate(call({ path: "/a/b" })).effect).toBe("allow");
  });

  it("asks when it is an ask rule and the call would be allowed", () => {
    const prod = `rule prod { when labels.env == "prod" ask }`;
    const policy = compilePolicy(`${prod} rule rest { allow } default deny`);
    expect(policy.evaluate(CALL)).toMatchObject({
      effect: "ask",
      rule: "prod",
    });
    expect(compilePolicy(`${prod} default allow`).evaluate(CALL)).toMatchObject(
      { effect: "ask", rule: "prod" },
    );
    // Asking would let a person approve what the policy may well deny.
    expect(compilePolicy(`${prod} default deny`).evaluate(CALL)).toMatchObject({
      effect: "deny",
      reason:
        "no rule matched; rule prod could not be decided: labels.env is missing",
    });
    expect(policy.evaluate({ ...CALL, labels: { env: "dev" } })).toMatchObject({
      effect: "allow",
      rule: "rest",
    });
  });

  it("does not allow when it is an allow rule, but still brings its limit", () => {
    const text = `
rule narrow { when args.size < 10 allow limit 1 per 1h by session }
rule wide { when tool == "read_file" allow }
default deny`;
    const policy = compilePolicy(text);
    expect(policy.evaluate(call({}))).toMatchObject({
      effect: "allow",
      rule: "wide",
      matched: ["wide"],
      obligations: [{ kind: "limit", rule: "narrow" }],
    });
    expect(policy.evaluate(call({ size: 20 })).obligations).toEqual([]);
    expect(policy.evaluate({ ...call({}), tool: "x" })).toMatchObject({
      effect: "deny",
      reason:
        "no rule matched; rule narrow could not be decided: args.size is missing",
    });
  });
});

describe("the three values", () => {
  const T = "true";
  const F = "false";
  const U = "args.gone";

  it("follow Kleene's tables whichever side comes first", () => {
    const and = (a: string, b: string) => truthOf(`${a} and ${b}`);
    const or = (a: string, b: string) => truthOf(`${a} or ${b}`);
    for (const [a, b, both, one] of [
      [T, T, "true", "true"],
      [T, F, "false", "true"],
      [F, F, "false", "false"],
      [T, U, "undecided", "true"],
      [F, U, "false", "undecided"],
      [U, U, "undecided", "undecided"],
    ] as const) {
      expect([a, b, and(a, b), and(b, a)]).toEqual([a, b, both, both]);
      expect([a, b, or(a, b), or(b, a)]).toEqual([a, b, one, one]);
    }
    expect(truthOf("not args.gone")).toBe("undecided");
  });

  it.each<[string, Json | undefined, string]>([
    // Equality with a value of another type is no answer, either way round.
    [`args.x == "prod"`, ["prod"], "undecided"],
    [`args.x != "prod"`, ["prod"], "undecided"],
    [`args.x == "prod"`, undefined, "undecided"],
    [`args.x == "1"`, 1, "undecided"],
    [`args.x == "prod"`, null, "undecided"],
    [`args.x == null`, null, "true"],
    [`args.x == null`, "a", "false"],
    [`args.x == null`, undefined, "undecided"],
    [`args.x == ["a", "b"]`, ["a", "b"], "true"],
    [`args.x == ["a", "b"]`, ["a"], "false"],
    [`args.x == ["a", "b"]`, ["a", 1], "undecided"],
    [`args.x == ["a", "b"]`, ["c", 1], "false"],
    [`args.x == args.x`, { a: 1 }, "undecided"],
    // Search
    [`args.x in ["a", "b"]`, "b", "true"],
    [`args.x in ["a", "b"]`, 5, "undecided"],
    [`"a" in args.x`, ["b", 5, "a"], "true"],
    [`"a" in args.x`, ["b", 5], "undecided"],
    [`"a" in args.x`, ["b"], "false"],
    [`"a" in args.x`, "abc", "undecided"],
    [`args.x in []`, "a", "false"],
    // Lists
    [`any(i in args.x, i == "a")`, [1, "a"], "true"],
    [`any(i in args.x, i == "a")`, [1, "b"], "undecided"],
    [`any(i in args.x, i == "a")`, [], "false"],
    [`all(i in args.x, i == "a")`, [1, "b"], "false"],
    [`all(i in args.x, i == "a")`, [1, "a"], "undecided"],
    [`all(i in args.x, i == "a")`, [], "true"],
    [`all(i in args.x, i == "a")`, "a", "undecided"],
    // Fields
    [`has(args.x)`, null, "true"],
    [`has(args.x)`, undefined, "false"],
    [`has(args.x.y)`, undefined, "false"],
    [`has(args.x.y)`, null, "false"],
    [`has(args.x.y)`, { y: 0 }, "true"],
    [`has(args.x.y)`, {}, "false"],
    // A model that sends an object as a string of JSON has sent something.
    [`has(args.x.y)`, `{"y":1}`, "undecided"],
    [`has(args.x[1])`, ["a"], "false"],
    [`has(args.x[0])`, ["a"], "true"],
    [`has(args.x[0])`, { 0: "a" }, "undecided"],
    [`has(args.x.length)`, ["a"], "undecided"],
    [`(args.x ?? false)`, undefined, "false"],
    [`(args.x ?? false)`, null, "undecided"],
    [`(args.x ?? false)`, "yes", "undecided"],
    [`(args.x.y ?? true)`, null, "true"],
    [`(args.x.y ?? true)`, "s", "undecided"],
    // Numbers
    [`args.x < 5`, 4, "true"],
    [`args.x < 5`, "4", "undecided"],
    [`args.x / 0 > 5`, 4, "undecided"],
    [`args.x * 1s <= 2m`, 120, "true"],
    [`args.x * 1s <= 2m`, 121, "false"],
    [`size(args.x) == 3B`, "é1", "true"],
    [`size(args.x) == 10B`, { a: "é" }, "true"],
    [`count(args.x) == 2`, { a: 1, b: 2 }, "true"],
    [`count(args.x) == 2`, "ab", "undecided"],
    [`type(args.x) == "list"`, [], "true"],
    [`type(args.x) == "list"`, "[]", "false"],
    [`all(k in keys(args.x), k in ["a", "b"])`, { a: 1, c: 1 }, "false"],
    [`starts_with(args.x, "ab")`, "abc", "true"],
    [`starts_with(args.x, ["a"])`, ["a", 1], "true"],
    [`starts_with(args.x, ["a", "b"])`, ["a", 1], "undecided"],
    [`starts_with(args.x, ["a"])`, "a", "undecided"],
    [`lower(args.x) == "straße"`, "STRAßE", "true"],
  ])("%s with x = %j is %s", (condition, x, want) => {
    const args = x === undefined ? {} : { x };
    expect(truthOf(condition, call(args))).toBe(want);
  });

  it("does not see fields that every object inherits", () => {
    for (const name of ["constructor", "__proto__", "toString"]) {
      expect(truthOf(`has(args.${name})`)).toBe("false");
      expect(truthOf(`has(labels.${name})`)).toBe("false");
    }
    const sent = JSON.parse('{"__proto__": "x"}') as CallContext["args"];
    expect(truthOf(`args.__proto__ == "x"`, call(sent))).toBe("true");
  });
});

describe("what a call says about itself", () => {
  it("counts anything but a plain trusted as tainted", () => {
    const odd = { ...CALL, taint: "maybe" } as unknown;
    expect(truthOf("tainted", odd as CallContext)).toBe("true");
    expect(truthOf("tainted")).toBe("false");
  });

  it.each([
    ["2024-01-01T00:00:00Z", "00:00", "mon"],
    ["2024-02-29T17:29:59.999Z", "17:29", "thu"],
    ["1969-12-31T23:59:59Z", "23:59", "wed"],
    ["1970-01-04T06:05:00Z", "06:05", "sun"],
  ])("reads %s as %s on a %s", (at, time, weekday) => {
    const context = { ...CALL, now: Date.parse(at) };
    expect(
      truthOf(`time == ${time} and weekday == "${weekday}"`, context),
    ).toBe("true");
  });

  it("does not guess a time that is not a number", () => {
    const context = { ...CALL, now: Number.NaN };
    expect(truthOf("time < 12:00", context)).toBe("undecided");
    expect(truthOf(`weekday == "mon"`, context)).toBe("undecided");
  });
});

describe("combining rules", () => {
  it("gives the same effect in any order of the rules", () => {
    const rules = [
      `rule a { when args.n > 0 allow }`,
      `rule b { when args.n > 1 ask }`,
      `rule c { when args.n > 2 deny }`,
    ];
    const orders = [
      [0, 1, 2],
      [2, 1, 0],
      [1, 2, 0],
    ];
    for (const order of orders) {
      const policy = compilePolicy(order.map((at) => rules[at]).join("\n"));
      const effects = [0, 1, 2, 3].map(
        (n) => policy.evaluate(call({ n })).effect,
      );
      expect(effects).toEqual(["deny", "allow", "ask", "deny"]);
    }
  });

  it("denies when nothing matches and the policy names no default", () => {
    expect(compilePolicy("").evaluate(CALL)).toMatchObject({
      effect: "deny",
      reason: "no rule matched",
    });
  });

  it("merges obligations to the strictest of each", () => {
    const policy = compilePolicy(`
rule a {
  allow
  limit 5 per 1m by session
  limit 50 per 1h by session
  budget "usd" args.n max 100
  redact "a+", "b"
  max-result 1MB
  timeout 30s
  log info
}
rule b {
  ask
  budget "usd" args.n * 2 max 500
  budget "calls" 1 max 10
  redact "b", "c"
  max-result 64KB
  timeout 1m
  log warn
}`);
    expect(policy.evaluate(call({ n: 7 }))).toMatchObject({
      effect: "ask",
      rule: "b",
      matched: ["a", "b"],
      obligations: [
        {
          kind: "limit",
          rule: "a",
          limit: { count: 5, windowMs: 60_000, per: "session" },
        },
        {
          kind: "limit",
          rule: "a",
          limit: { count: 50, windowMs: 3_600_000, per: "session" },
        },
        { kind: "budget", name: "usd", amount: 14, max: 100, rule: "a" },
        { kind: "budget", name: "calls", amount: 1, max: 10, rule: "b" },
        { kind: "redact", patterns: ["a+", "b", "c"] },
        { kind: "max-result-bytes", bytes: 64_000 },
        { kind: "timeout", ms: 30_000 },
        { kind: "log", level: "warn" },
      ],
    });
  });

  it("denies a call whose budget cannot be worked out or would be refilled", () => {
    const policy = compilePolicy(
      `rule buy { when tool == "read_file" allow budget "usd" args.qty * args.price max 100 }`,
    );
    const reasons = [
      { qty: 2 },
      { qty: 2, price: "3" },
      { qty: -2, price: 3 },
      { qty: 1e200, price: 1e200 },
    ].map((args) => {
      const decision = policy.evaluate(call(args));
      expect(decision).toMatchObject({
        effect: "deny",
        rule: "buy",
        obligations: [],
      });
      return decision.reason.replace(/^.*: /, "");
    });
    expect(reasons).toEqual([
      "args.price is missing",
      "args.price is a string, where a number is needed",
      "args.qty * args.price is below zero",
      "args.qty * args.price is not a finite number",
    ]);
  });

  it("keeps only the log of a rule that denies", () => {
    const policy = compilePolicy(
      `rule a { allow timeout 1s } rule b { deny log warn }`,
    );
    expect(policy.evaluate(CALL).obligations).toEqual([
      { kind: "log", level: "warn" },
    ]);
  });
});

describe("the step budget", () => {
  it("denies the call when it runs out, whatever the default is", () => {
    const text = `rule a { when any(i in args.l, i ~ "x+y$") ask } default allow`;
    const policy = compilePolicy(text, { maxSteps: 500 });
    expect(policy.evaluate(call({ l: ["a"] })).effect).toBe("allow");
    expect(policy.evaluate(call({ l: ["x".repeat(1000)] }))).toMatchObject({
      effect: "deny",
      reason: "the call takes more than 500 steps to decide",
      matched: [],
    });
  });

  it("is not hidden by an or, a fallback, or a has beside it", () => {
    const long = { s: "x".repeat(1000), t: true };
    for (const condition of [
      `args.s ~ "x+y$" or true`,
      `args.t and (args.s ~ "x+y$" or not has(args.t))`,
    ]) {
      const policy = compilePolicy(
        `rule a { when ${condition} allow } default allow`,
        { maxSteps: 500 },
      );
      expect(policy.evaluate(call(long)).effect).toBe("deny");
    }
  });

  it("counts the same number every time", () => {
    const text = `rule a { when args.s ~ "(a|b)+c" allow } default ask`;
    const context = call({ s: "ababab".repeat(20) });
    let least = 1;
    while (
      compilePolicy(text, { maxSteps: least }).evaluate(context).effect ===
      "deny"
    ) {
      least += 1;
    }
    for (let round = 0; round < 3; round += 1) {
      const enough = compilePolicy(text, { maxSteps: least });
      const short = compilePolicy(text, { maxSteps: least - 1 });
      expect(enough.evaluate(context).effect).toBe("ask");
      expect(short.evaluate(context).effect).toBe("deny");
    }
  });

  it("does not throw on a call that is not one", () => {
    const policy = compilePolicy(
      `rule a { when args.x == "a" and labels.y == "b" allow } default allow`,
    );
    for (const odd of [{}, { args: null }, { args: { x: "a" } }]) {
      const context: unknown = odd;
      expect(policy.evaluate(context as CallContext).effect).toBe("deny");
    }
  });
});
