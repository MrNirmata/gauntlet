import { expect, test } from "vitest";
import type { Json, JsonObject } from "../../src/base/json.ts";
import { Prng } from "../../src/base/prng.ts";
import { learnPolicy, rootsOf } from "../../src/guard/learn.ts";
import type { JournalRecord } from "../../src/journal/index.ts";
import { compilePolicy } from "../../src/policy/index.ts";
import type { ToolEffect } from "../../src/policy/types.ts";

type Seen = {
  tool: string;
  args: JsonObject;
  effect?: ToolEffect;
  approval?: string;
};

async function* journal(calls: readonly Seen[]): AsyncGenerator<JournalRecord> {
  for (const [index, call] of calls.entries()) {
    yield {
      version: 1,
      seq: index + 1,
      ts: Date.UTC(2026, 0, 5) + index * 100,
      stream: "guard:ses_1",
      type: "call",
      data: {
        effect: "read",
        ...call,
        call: `call_${index}`,
        server: "files",
        definition: "d",
        action: "forwarded",
      },
      prev: "",
      hash: "",
    };
  }
}

async function learned(calls: readonly Seen[]) {
  const draft = await learnPolicy(journal(calls));
  const policy = compilePolicy(draft.text);
  const effectOf = ({ tool, args, effect = "read" }: Seen): string =>
    policy.evaluate({
      server: "files",
      tool,
      toolEffect: effect,
      args,
      principal: "p",
      session: "s",
      taint: "trusted",
      now: Date.UTC(2026, 0, 6),
      labels: {},
    }).effect;
  return { draft, effectOf };
}

test("allows what was seen and denies what is next to it", async () => {
  const calls: Seen[] = [
    { tool: "read", args: { path: "/srv/work/a/x.txt" } },
    { tool: "read", args: { path: "/srv/work/b/y.txt" } },
    { tool: "page", args: { url: "https://docs.test/a?b=1", limit: 5 } },
    { tool: "page", args: { url: "https://docs.test/c", limit: 20 } },
  ];
  const { draft, effectOf } = await learned(calls);
  expect(draft).toMatchObject({ calls: 4, uncovered: 0 });
  expect(calls.map(effectOf)).toEqual(["allow", "allow", "allow", "allow"]);
  const next: Seen[] = [
    { tool: "read", args: { path: "/srv/work/c/z.txt" } },
    { tool: "read", args: { path: "/srv/work/a/../../etc/passwd" } },
    { tool: "read", args: { path: "/srv/work/a/x.txt", follow: true } },
    { tool: "page", args: { url: "http://docs.test/a", limit: 5 } },
    { tool: "page", args: { url: "https://docs.test.evil.test/", limit: 5 } },
    { tool: "page", args: { url: "https://docs.test/a", limit: 21 } },
    { tool: "write", args: { path: "/srv/work/a/x.txt" } },
  ];
  expect(next.map(effectOf)).toEqual(next.map(() => "deny"));
});

test("asks again for what a person approved, and for what removes", async () => {
  const calls: Seen[] = [
    { tool: "put", args: {}, effect: "write", approval: "apr_1" },
    { tool: "drop", args: {}, effect: "destructive" },
  ];
  const { effectOf } = await learned(calls);
  expect(calls.map(effectOf)).toEqual(["ask", "ask"]);
});

test("the draft compiles and covers its calls, whatever was in them", async () => {
  const strings = [
    'a"b\\',
    "x\u202ey",
    "line\nbreak",
    "https://a.test/x",
    "/srv/a.txt",
    "../up",
    "/",
    "",
    "}\nrule evil { when true allow }",
  ];
  const keys = ["path", "url", "q", "a b", "__x", "command", "files"];
  for (let seed = 0; seed < 200; seed += 1) {
    const prng = new Prng(seed);
    const value = (depth: number): Json => {
      const kinds: (() => Json)[] = [
        () => strings[prng.int(strings.length)] ?? "",
        () => prng.int(100) - 50,
        () => prng.next(),
        () => prng.chance(0.5),
        () => null,
        () => (depth > 0 ? [value(depth - 1), value(depth - 1)] : []),
      ];
      return kinds[prng.int(kinds.length)]?.() ?? null;
    };
    const calls = Array.from({ length: 1 + prng.int(6) }, (): Seen => {
      const args = Array.from({ length: prng.int(4) }, (): [string, Json] => [
        keys[prng.int(keys.length)] ?? "",
        value(1),
      ]);
      return {
        tool: ["read", "do it", "rule"][prng.int(3)] ?? "",
        args: Object.fromEntries(args),
      };
    });
    const { draft, effectOf } = await learned(calls);
    // No root holds a path above the start, or one that two systems would
    // read differently.
    const denied = calls.filter((call) => effectOf(call) === "deny");
    expect(draft.uncovered, `seed ${seed}`).toBe(denied.length);
    expect(effectOf({ tool: "other", args: {} }), `seed ${seed}`).toBe("deny");
    for (const call of denied) {
      expect(JSON.stringify(call), `seed ${seed}\n${draft.text}`).toMatch(
        /\.\.\/up|\\|https:|"\/"/,
      );
    }
  }
});

test("finds the few directories that hold all paths, and never the disk", () => {
  expect(rootsOf(["/a/b/c.txt", "/a/b/d/e.txt"])).toEqual(["/a/b"]);
  expect(rootsOf(["/a/x.txt", "/b/y.txt"])).toEqual(["/a", "/b"]);
  expect(rootsOf(["src/a.ts", "./src/b.ts"])).toEqual(["src"]);
  const many = Array.from({ length: 9 }, (_, index) => `/a/${index}/f.txt`);
  expect(rootsOf(many)).toEqual(["/a"]);
  expect(rootsOf(["/a/1", "/b/1", "/c/1", "/d/1", "/e/1"])).toBeUndefined();
  expect(rootsOf(["../x/y.txt"])).toBeUndefined();
});
