import { expect, it } from "vitest";
import { digest } from "../../src/base/json.ts";
import { SEMANTICS } from "../../src/policy/digest.ts";
import { compilePolicy } from "../../src/policy/index.ts";
import type { CallContext } from "../../src/policy/types.ts";

// When this fails, a policy somewhere decides a call differently than before.
// If that is meant, raise SEMANTICS and write the new digest next to it.
const DECISIONS: Readonly<Record<number, string>> = {
  2: "dd7317303ca1e9f28d6a666811f94acbe83299c171776f97d1e762dac73e60a1",
};

const CONDITIONS = [
  'args.path within ["/srv/work"]',
  'args.path within ["/srv/work"] and not (args.path matches "*.pem")',
  "is_private_host(args.url)",
  'host(args.url) == "example.com"',
  'command_words(args.cmd)[0] == "git"',
  'args.name matches "a*b"',
  'args.name ~ "^a(b|c)+$"',
  "count(args.list) > 1",
  'any(x in args.list, x == "a")',
  'all(x in args.list, x == "a")',
  "has(args.path)",
  "size(args.name) < 4B",
];
const VALUES: readonly Record<string, string | readonly string[]>[] = [
  {},
  ...[
    "/srv/work/a",
    "/srv/work/../x",
    "/srv/work/k.pem",
    "/srv/workshop",
    "/srv/work/%2e%2e/x",
    "/srv/work/a\u200b",
    "a",
    "",
  ].map((path) => ({ path })),
  ...[
    "https://example.com/x",
    "https://example.com./x",
    "https://example.com../x",
    "http://127.0.0.1../",
    "http://0x7f.1/",
    "http://[::ffff:10.0.0.1]/",
    "http://[8.8.8.8]/",
    "https://example.com@10.0.0.1/",
    "http://169.254.169.254/",
    "http://8.8.8.8/",
    "x",
  ].map((url) => ({ url })),
  ...["git status", "git status; ls", "git $(id)", "'git' log", "'", ""].map(
    (cmd) => ({ cmd }),
  ),
  ...["ab", "acb", "abcb", "a\nb", "", "\u{1f600}"].map((name) => ({ name })),
  ...[[], ["a"], ["a", "b"], ["a", "a"]].map((list) => ({ list })),
];

it("decides as the semantics it names always did", () => {
  const decided = CONDITIONS.map((condition) =>
    ["allow", 'deny "d"', 'ask "a"'].map((effect) => {
      const policy = compilePolicy(
        `policy "p"\nrule r { when ${condition} ${effect} }\ndefault ${effect === "allow" ? "deny" : "allow"}\n`,
      );
      return VALUES.map((args) => {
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
        return policy.evaluate(call).effect;
      });
    }),
  );
  expect(digest(decided)).toBe(DECISIONS[SEMANTICS]);
});
