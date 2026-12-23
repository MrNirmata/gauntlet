import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findCommand, runCommand } from "../../src/base/command.ts";
import { commands } from "../../src/policy/cli.ts";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "policy-cli-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function write(files: Readonly<Record<string, string>>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  }
}

async function gauntlet(...args: string[]) {
  const argv = ["policy", ...args];
  const command = findCommand(commands, argv);
  if (!command) throw new Error(`no command ${argv.join(" ")}`);
  let stdout = "";
  let stderr = "";
  const code = await runCommand(command, argv, {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    cwd: dir,
    env: {},
    signal: new AbortController().signal,
  });
  return { code, stdout, stderr };
}

const GOOD = `rule read {
  when effect == "read"
  allow
}

default deny
`;

describe("policy check", () => {
  it("answers 0 for a good policy, 1 for a bad one, 2 for one that is not there", async () => {
    write({ "good.policy": GOOD, "bad.policy": "rule r { alow }" });
    const good = await gauntlet("check", "good.policy");
    expect(good.code).toBe(0);
    expect(good.stdout).toMatch(
      /^good: 1 rule, 0 warnings, digest [0-9a-f]+\n$/,
    );
    const bad = await gauntlet("check", "bad.policy");
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain("bad.policy:1:10: error: expected when");
    expect((await gauntlet("check", "none.policy")).code).toBe(2);
    expect((await gauntlet("check")).code).toBe(2);
  });

  it("prints warnings, and fails on them only with --strict", async () => {
    write({
      "a.policy": `rule r { when tool == "reed" allow }`,
      "tools.json": `{"tools": [{"name": "read", "effect": "read"}]}`,
    });
    const args = ["check", "a.policy", "--tools", "tools.json"];
    const loose = await gauntlet(...args);
    expect(loose.code).toBe(0);
    expect(loose.stdout).toContain("did you mean read?");
    expect((await gauntlet(...args, "--strict")).code).toBe(1);
    const json = JSON.parse((await gauntlet(...args, "--json")).stdout);
    expect(json).toMatchObject({
      ok: true,
      name: "a",
      diagnostics: [{ code: "unknown-tool", file: "a.policy" }],
    });
  });

  it("does not take an inventory it cannot read", async () => {
    write({ "a.policy": GOOD, "t.json": `[{"name": "x", "effect": "raed"}]` });
    const result = await gauntlet("check", "a.policy", "--tools", "t.json");
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("t.json: tool 0: effect is one of");
  });

  it("finds a cycle through a symlink", async () => {
    write({ "a.policy": `include "b.policy"` });
    symlinkSync(path.join(dir, "a.policy"), path.join(dir, "b.policy"));
    const result = await gauntlet("check", "a.policy");
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("include-cycle");
  });

  it("finds includes next to the file that names them", async () => {
    write({
      "a.policy": `include "lib/b.policy" rule r { when x ask }`,
      "lib/b.policy": `include "c.policy"`,
      "lib/c.policy": "let x = tainted",
    });
    expect((await gauntlet("check", "a.policy")).code).toBe(0);
  });

  it("prints no control characters from a policy", async () => {
    write({ "a.policy": `rule \u001b[2J { allow }` });
    const { stdout } = await gauntlet("check", "a.policy");
    expect(stdout).not.toContain("\u001b");
    const json = await gauntlet("check", "a.policy", "--json");
    expect(json.stdout).not.toContain("\u001b");
    JSON.parse(json.stdout);
  });
});

describe("policy test", () => {
  const TEST = `test "reads" { call { tool: "t" effect: "read" } expect allow by read }`;

  it("runs the tests beside the policy, and says what they miss", async () => {
    write({ "a.policy": GOOD, "a.test.policy": TEST });
    const result = await gauntlet("test", "a.policy");
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(result.stdout).toBe(`ok    reads
1 test, 0 failed
1 rule, 0 never matched
3 mutants, 1 that no test notices
  default: deny turned into allow
`);
    expect((await gauntlet("test", "a.policy", "--strict")).code).toBe(1);
  });

  it("answers 1 for a failed test and for no tests at all", async () => {
    write({
      "a.policy": GOOD,
      "wrong.policy": `test "w" { call { tool: "t" } expect ask }`,
    });
    const result = await gauntlet("test", "a.policy", "wrong.policy");
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(
      "wrong.policy:1: expected ask, got deny by default",
    );
    expect((await gauntlet("test", "a.policy")).code).toBe(1);
  });

  it("answers 2 when the policy does not compile", async () => {
    write({ "a.policy": "rule r { alow }" });
    const result = await gauntlet("test", "a.policy");
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("a.policy does not compile");
  });
});

describe("policy fmt", () => {
  it("prints, checks, and writes", async () => {
    write({ "a.policy": `rule read{when effect=="read" allow}default deny` });
    expect((await gauntlet("fmt", "a.policy")).stdout).toBe(GOOD);
    expect((await gauntlet("fmt", "a.policy", "--check")).code).toBe(1);
    const written = await gauntlet("fmt", "a.policy", "--write");
    expect(written).toMatchObject({ code: 0, stdout: "a.policy\n" });
    expect(readFileSync(path.join(dir, "a.policy"), "utf8")).toBe(GOOD);
    expect((await gauntlet("fmt", "a.policy", "--check")).code).toBe(0);
  });

  it("writes no file when one of them does not parse", async () => {
    write({ "a.policy": "default   deny", "b.policy": "rule {" });
    const result = await gauntlet("fmt", "a.policy", "b.policy", "--write");
    expect(result.code).toBe(2);
    expect(readFileSync(path.join(dir, "a.policy"), "utf8")).toBe(
      "default   deny",
    );
  });
});

describe("policy explain", () => {
  it("shows each part of each rule, and what is undecided", async () => {
    write({
      "a.policy": `rule r { when effect == "read" and args.path within "/a" allow timeout 5s }`,
    });
    const call = ["explain", "a.policy", "--tool", "t", "--effect", "read"];
    const yes = await gauntlet(...call, "--args", `{"path": "/a/b"}`);
    expect(yes.code).toBe(0);
    expect(yes.stdout).toBe(`allow by r: rule r allows this
  timeout 5000ms

r  allow  yes
  yes        effect == "read"
  yes        args.path within "/a"
`);
    const no = await gauntlet(...call);
    expect(no.code).toBe(1);
    expect(no.stdout).toContain(
      `  undecided  args.path within "/a"  (args.path is missing)`,
    );
  });

  it("takes a recorded call, and refuses one with an unknown field", async () => {
    write({
      "a.policy": `rule r { when labels.env == "dev" and tainted ask }`,
      "call.json": `{"tool": "t", "taint": "untrusted", "labels": {"env": "dev"}}`,
      "odd.json": `{"tool": "t", "tainted": true}`,
    });
    const ask = await gauntlet("explain", "a.policy", "--call", "call.json");
    expect(ask.code).toBe(1);
    expect(ask.stdout).toMatch(/^ask by r/);
    const odd = await gauntlet("explain", "a.policy", "--call", "odd.json");
    expect(odd.code).toBe(2);
    expect(odd.stderr).toBe("odd.json: tainted is not a field of a call\n");
    expect((await gauntlet("explain", "a.policy")).code).toBe(2);
  });
});

describe("policy diff", () => {
  it("replays calls and answers 1 when a decision changes", async () => {
    write({
      "a.policy": GOOD,
      "b.policy": GOOD.replace("allow", "ask"),
      "calls.jsonl": `{"tool": "x", "toolEffect": "read"}\n\n{"tool": "y"}\n`,
    });
    const args = ["diff", "a.policy", "b.policy", "--calls", "calls.jsonl"];
    const changed = await gauntlet(...args);
    expect(changed.code).toBe(1);
    expect(
      changed.stdout,
    ).toBe(`call 0 x: allow by read -> ask by read (stricter)
  rule read asks for a person
2 calls: 0 looser, 1 stricter, 0 changed otherwise
`);
    const same = ["diff", "a.policy", "a.policy", "--calls", "calls.jsonl"];
    expect((await gauntlet(...same)).code).toBe(0);
  });

  it("names the line of a call it cannot read", async () => {
    write({ "a.policy": GOOD, "c.jsonl": `{"tool": "x"}\n{"tool": 5}\n` });
    const args = ["diff", "a.policy", "a.policy", "--calls", "c.jsonl"];
    const result = await gauntlet(...args);
    expect(result).toMatchObject({
      code: 2,
      stderr: "c.jsonl:2: tool is a string\n",
    });
  });
});
