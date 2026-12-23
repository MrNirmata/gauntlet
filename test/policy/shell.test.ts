import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { Prng } from "../../src/base/prng.ts";
import { compilePolicy } from "../../src/policy/engine.ts";
import { readCommand } from "../../src/policy/shell.ts";

describe("command_words", () => {
  it.each<[string, string[]]>([
    ["git status", ["git", "status"]],
    ["  git\t log  ", ["git", "log"]],
    [`git commit -m "a; b | c"`, ["git", "commit", "-m", "a; b | c"]],
    [`echo 'it''s' a"b"c`, ["echo", "its", "abc"]],
    [`echo "a\\"b" "\\n" '\\n' \\;`, ["echo", 'a"b', "\\n", "\\n", ";"]],
    [`echo "" ''`, ["echo", "", ""]],
    ["echo a#b", ["echo", "a#b"]],
    ["env A=1 make", ["env", "A=1", "make"]],
    [`"if" x`, ["if", "x"]],
    ["ls a~ b~c", ["ls", "a~", "b~c"]],
  ])("splits %s", (line, words) => {
    expect(readCommand(line)).toEqual({ ok: true, words });
  });

  it.each([
    "git status; rm -rf /",
    "git status && rm x",
    "git status || rm x",
    "git status | sh",
    "git status & rm x",
    "git status\nrm x",
    "git status\r\nrm x",
    "git status \\\n rm",
    "git log $(rm x)",
    "git log `rm x`",
    'git log "$(rm x)"',
    'git log "`rm x`"',
    "git log $HOME",
    "git log \u0024{IFS}x",
    "git log $'\\x3b'",
    "git log > /etc/passwd",
    "git log < x",
    "git diff <(rm x)",
    "(git status)",
    "{ git status; }",
    "git add *",
    "git add a?",
    "git add [ab]",
    "git add {a,b}",
    "cat ~/.ssh/id_rsa",
    "cat --file=~/.ssh/id_rsa",
    "GIT_PAGER=rm git log",
    "PATH+=x git log",
    "! git status",
    "time rm x",
    "if true",
    "git status # rm",
    "git log 'open",
    'git log "open',
    "git status \\",
    "git status\0",
    "git\u00a0status",
    "git st\u200batus",
    "",
    "   ",
  ])("has no words for %j", (line) => {
    expect(readCommand(line).ok).toBe(false);
  });

  it("splits what it accepts the way sh does", () => {
    const pieces = [
      "a",
      "b",
      " ",
      "  ",
      "\t",
      "'",
      '"',
      "\\",
      "$",
      ";",
      "#",
      "=",
      "x=",
      "~",
      "!",
      "}",
      "if",
      "-",
      "é",
      "/",
      "%",
      "^",
    ];
    const lines: string[] = [];
    const wanted: string[] = [];
    for (let seed = 0; lines.length < 1500; seed += 1) {
      const prng = new Prng(seed);
      // A command that prints its arguments stands in front, so the first
      // word is a word like any other for the shell under test.
      const line = Array.from({ length: 1 + prng.int(9) }, () =>
        prng.pick(pieces),
      ).join("");
      const read = readCommand(`show ${line}`);
      if (!read.ok) continue;
      lines.push(`show ${line}`);
      wanted.push(
        read.words
          .slice(1)
          .map((word) => `<${word}>`)
          .join(""),
      );
    }
    // One shell runs all of them. show writes each argument in brackets.
    const script = `show() { for w do printf '<%s>' "$w"; done; printf '\\n'; }\nHOME=/home/x\n${lines.join("\n")}\n`;
    const out = execFileSync("/bin/sh", ["-c", script], {
      encoding: "utf8",
      env: {},
    });
    const got = out.split("\n").slice(0, -1);
    expect(got.length).toBe(wanted.length);
    got.forEach((line, index) => {
      expect(line, lines[index]).toBe(wanted[index]);
    });
  });

  it("lets a policy allow git status and not what is chained to it", () => {
    const policy = compilePolicy(`
rule git {
  when command_words(args.cmd)[0] == "git"
    and command_words(args.cmd)[1] in ["status", "log"]
  allow
}
rule plain { when not plain_command(args.cmd) deny "one plain command at a time" }`);
    const decide = (cmd: string) =>
      policy.evaluate({
        server: "s",
        tool: "shell",
        toolEffect: "unknown",
        args: { cmd },
        principal: "p",
        session: "s",
        taint: "trusted",
        now: 0,
        labels: {},
      });
    expect(decide("git status").effect).toBe("allow");
    expect(decide("git push")).toMatchObject({ effect: "deny" });
    expect(decide("git status; rm -rf /")).toMatchObject({
      effect: "deny",
      rule: "plain",
      reason: "one plain command at a time",
    });
  });
});
