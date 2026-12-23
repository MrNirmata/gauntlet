import { describe, expect, it } from "vitest";
import { Prng } from "../../src/base/prng.ts";
import { formatPolicy, formatSource } from "../../src/policy/format.ts";
import { parse } from "../../src/policy/parser.ts";
import {
  formatDiagnostic,
  MAX_DIAGNOSTICS,
  Report,
} from "../../src/policy/source.ts";
import { anyFile, bare } from "./generate.ts";

function read(text: string) {
  const report = new Report();
  const parsed = parse({ id: "p", text }, report);
  return { ...parsed, diagnostics: report.diagnostics, errors: report.errors };
}

function format(text: string): string {
  const report = new Report();
  const out = formatSource({ id: "p", text }, report);
  if (out === undefined) {
    throw new Error(report.diagnostics.map(formatDiagnostic).join(""));
  }
  return out;
}

const condition = (text: string) => {
  const { file, diagnostics } = read(`let x = ${text}`);
  expect(diagnostics).toEqual([]);
  return bare(file.items[0]);
};

describe("the grammar", () => {
  it("reads back every tree the formatter writes", () => {
    for (let seed = 0; seed < 1500; seed += 1) {
      const file = anyFile(new Prng(seed));
      const text = formatPolicy(file);
      const again = read(text);
      expect(
        again.diagnostics.map(formatDiagnostic).join(""),
        `seed ${seed}\n${text}`,
      ).toBe("");
      expect(bare(again.file.items), `seed ${seed}\n${text}`).toEqual(
        bare(file.items),
      );
      expect(formatPolicy(again.file), `seed ${seed}`).toBe(text);
    }
  });

  it("binds operators in the order the reference gives", () => {
    expect(condition("not a or b and c == d + e * -f ?? g")).toEqual(
      condition("(not a) or (b and (c == (d + (e * (-(f ?? g))))))"),
    );
    expect(condition("a - b - c")).toEqual(condition("(a - b) - c"));
    expect(condition("a ?? b ?? c")).toEqual(condition("a ?? (b ?? c)"));
    expect(condition("not a == b")).toEqual(condition("not (a == b)"));
  });

  it("keeps the hyphen in a name and takes a minus sign with spaces", () => {
    expect(condition("args.dry-run")).toMatchObject({
      value: { path: [{ name: "dry-run" }] },
    });
    expect(condition("a - b")).toMatchObject({ value: { op: "-" } });
  });

  it("takes any word as a field name", () => {
    expect(condition('args.in.rule["when"]')).toMatchObject({
      value: { path: [{ name: "in" }, { name: "rule" }, { name: "when" }] },
    });
  });
});

describe("the formatter", () => {
  it("keeps every comment and settles in one pass", () => {
    const text = `
# about the file


# about the policy
policy "x"   # same line
let a = [ # inside
  "one", "two" ]
rule r { # after the brace
  # before when
  when a == b # when
    and # in the middle
    c
  allow   "why" # effect
  limit 3 per 1m by tool
  # before the brace
} # after the rule
test "t" {
  call { tool: "x", # field
    # last
  }
  expect allow by r # expected
}
# the end`;
    const once = format(text);
    for (const comment of text.match(/#.*/g) ?? []) {
      expect(once.split(comment.trimEnd()).length, comment).toBe(2);
    }
    expect(format(once)).toBe(once);
  });

  it("writes this policy this way", () => {
    expect(
      format(
        `policy 'x' let roots=["/a"] rule r{when effect=="read" and args.path within roots and tool in ["read_file","list_directory","stat_file"] allow limit 5 per 1m by session}default deny`,
      ),
    ).toBe(`policy 'x'
let roots = ["/a"]

rule r {
  when effect == "read"
    and args.path within roots
    and tool in ["read_file", "list_directory", "stat_file"]
  allow
  limit 5 per 1m by session
}

default deny
`);
  });
});

describe("errors", () => {
  it("reports each mistake once, with its place and what was meant", () => {
    const { diagnostics } = read(`policy "x"
lte a = 1
rule one {
  when a && b
  alow
}
rule two {
  when tool = "x"
  deny
  limit 3 per 1 by session
}
rule three {
  when (a or b
  deny
}
defualt deny
`);
    const seen = diagnostics.map(({ position, message, hint }) => [
      `${position.line}:${position.column}`,
      message,
      hint,
    ]);
    expect(seen).toEqual([
      [
        "2:1",
        "expected policy, include, let, rule, default, or test, found lte",
        "did you mean let?",
      ],
      ["4:10", "&& is not an operator here", "write and"],
      [
        "5:3",
        "expected when, allow, deny, or ask, found alow",
        "did you mean allow?",
      ],
      ["8:13", "= does not compare", "write =="],
      [
        "10:15",
        "expected a duration, such as 1m, found 1",
        "the unit goes right after the number",
      ],
      ["14:3", "expected ), found deny", undefined],
      [
        "16:1",
        "expected policy, include, let, rule, default, or test, found defualt",
        "did you mean default?",
      ],
    ]);
  });

  it("puts the caret under the place, past tabs, wide text, and escapes", () => {
    const { diagnostics } = read(`let a = \t"é\u{1f642}" $`);
    expect(diagnostics.map((item) => item.excerpt)).toEqual([
      `1 | let a =  "é🙂" $\n  | ${" ".repeat(15)}^`,
    ]);
    expect(diagnostics[0]?.position).toEqual({ line: 1, column: 15 });
  });

  it("shows a long line around the caret and never raw control characters", () => {
    const { diagnostics } = read(`let a = ["${"x".repeat(5000)}", $]\u001b[2J`);
    const shown = diagnostics.map(formatDiagnostic).join("");
    expect(shown).toContain("...");
    expect(shown).not.toContain("\u001b");
    for (const item of diagnostics)
      expect(item.excerpt.length).toBeLessThan(400);
  });

  it("names a missing brace at the block it belongs to", () => {
    const { diagnostics } = read(`rule a {\n  allow\nrule b { deny }\n`);
    expect(diagnostics).toMatchObject([
      { message: "rule a is never closed", position: { line: 1, column: 6 } },
    ]);
  });

  it("refuses characters that do not show, in strings and in comments", () => {
    const { diagnostics } = read(
      `let a = "x\u202ey"\nlet b = 1 # \u2066hidden\nlet c\u200b = 1\n`,
    );
    expect(diagnostics.map((item) => [item.code, item.position.line])).toEqual([
      ["invisible-character", 1],
      ["invisible-character", 2],
      ["bad-character", 3],
    ]);
  });

  it("refuses numbers and units it cannot hold exactly", () => {
    const codes = (text: string) =>
      read(`let a = ${text}`).diagnostics.map((item) => item.code);
    expect(codes("9007199254740993")).toEqual(["bad-number"]);
    expect(codes("007")).toEqual(["bad-number"]);
    expect(codes("0.5ms")).toEqual(["bad-number"]);
    expect(codes("5mins")).toEqual(["bad-unit"]);
    expect(codes("25:00")).toEqual(["bad-time"]);
    expect(codes("9:00")).toEqual(["bad-time"]);
    expect(codes("0.1s")).toEqual([]);
  });
});

describe("hostile input", () => {
  const PIECES = [
    "rule",
    "when",
    "allow",
    "deny",
    "let",
    "test",
    "call",
    "expect",
    "any",
    "include",
    "budget",
    "redact",
    "limit",
    "within",
    "not",
    "and",
    "ignoring",
    "{",
    "}",
    "(",
    ")",
    "[",
    "]",
    "=",
    "==",
    "??",
    "-",
    ".",
    ",",
    ":",
    "#",
    "\n",
    '"',
    "'",
    "\\",
    "\\u{",
    "1m",
    "3",
    "09:00",
    "x",
    '"s"',
    "\u0000",
    "\u202e",
    "\ud800",
    "🙂",
    "é",
  ];

  it("gets diagnostics and nothing else out of garbage", () => {
    for (let seed = 0; seed < 4000; seed += 1) {
      const prng = new Prng(seed);
      const text = Array.from({ length: prng.int(60) }, () =>
        prng.pick(PIECES),
      ).join(prng.pick(["", " "]));
      const { diagnostics, file } = read(text);
      expect(diagnostics.length, `seed ${seed}`).toBeLessThanOrEqual(
        MAX_DIAGNOSTICS,
      );
      // What did parse can be written down.
      formatPolicy(file);
    }
  });

  it("survives any one change to a good policy", () => {
    const good = formatPolicy(anyFile(new Prng("mutations")));
    const prng = new Prng(7);
    for (let round = 0; round < 1500; round += 1) {
      const at = prng.int(good.length + 1);
      const cut = prng.int(8);
      read(good.slice(0, at) + prng.pick(PIECES) + good.slice(at + cut));
    }
  });

  it("stops at a depth instead of running out of stack", () => {
    const deep = 200_000;
    const texts = [
      "(".repeat(deep),
      "[".repeat(deep),
      "not ".repeat(deep),
      "- ".repeat(deep),
      `a${" ?? a".repeat(deep)}`,
      `1${" + 1".repeat(deep)}`,
      `1${" * 1".repeat(deep)}`,
      "has(".repeat(deep),
      "any(x in ".repeat(deep / 2),
    ];
    for (const text of texts) {
      const { diagnostics } = read(`let a = ${text}`);
      expect(diagnostics[0]?.code, text.slice(0, 20)).toBe("too-deep");
    }
    const { diagnostics } = read(
      `test "t" { call { args: ${"[".repeat(deep)} } expect deny }`,
    );
    expect(diagnostics[0]?.code).toBe("too-deep");
  });

  it("takes a condition of ten thousand parts", () => {
    const parts = Array.from({ length: 10_000 }, (_, index) => `a${index}`);
    const text = `let x = ${parts.join(" or ")}`;
    const { diagnostics, file } = read(text);
    expect(diagnostics).toEqual([]);
    expect(bare(read(formatPolicy(file)).file)).toEqual(bare(file));
  });

  it("refuses a file over the size limit", () => {
    const { diagnostics } = read(" ".repeat(1_048_577));
    expect(diagnostics.map((item) => item.code)).toEqual(["too-large"]);
  });
});
