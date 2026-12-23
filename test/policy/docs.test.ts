import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BUILTINS } from "../../src/policy/builtins.ts";
import { compilePolicy } from "../../src/policy/engine.ts";
import { RESERVED } from "../../src/policy/expressions.ts";
import { formatSource } from "../../src/policy/format.ts";
import { Report } from "../../src/policy/source.ts";
import { runTests } from "../../src/policy/testing.ts";
import type { CallContext } from "../../src/policy/types.ts";
import { VARIABLES } from "../../src/policy/values.ts";

const ROOT = path.resolve(import.meta.dirname, "../..");
const DOC = readFileSync(path.join(ROOT, "docs/policy-language.md"), "utf8");
const EXAMPLES = [...DOC.matchAll(/```policy\n([\s\S]*?)```/g)].map(
  (match) => match[1] as string,
);

const COMMAND: CallContext = {
  server: "s",
  tool: "run_command",
  toolEffect: "unknown",
  args: {},
  principal: "p",
  session: "s",
  taint: "trusted",
  now: 0,
  labels: {},
};

describe("the language reference", () => {
  it("has examples that compile, are formatted, and pass their tests", () => {
    expect(EXAMPLES.length).toBeGreaterThan(4);
    for (const text of EXAMPLES) {
      expect(runTests(compilePolicy(text)).failed, text).toBe(0);
      expect(formatSource({ id: "doc", text }, new Report())).toBe(text);
    }
  });

  it("names every function, variable, reserved word, and warning", () => {
    const linter = readFileSync(path.join(ROOT, "src/policy/lint.ts"), "utf8");
    const codes = [
      ...linter.matchAll(
        /"([a-z]+(?:-[a-z]+)+|contradiction|shadowed|unlimited|unanchored)"/g,
      ),
    ].map((match) => match[1] as string);
    expect(codes.length).toBeGreaterThan(11);
    // The formatter pads the cells of a table.
    const doc = DOC.replace(/ +/g, " ");
    for (const name of BUILTINS.keys()) expect(doc).toContain(`| \`${name}(`);
    for (const name of [...VARIABLES.keys(), ...codes]) {
      expect(doc).toContain(`| \`${name}\` |`);
    }
    for (const name of RESERVED) expect(DOC).toContain(`\`${name}\``);
  });

  it("is right about its shell command example", () => {
    const text = EXAMPLES.find((item) => item.includes("git-reads"));
    const policy = compilePolicy(text ?? "");
    const effectOf = (command: string) =>
      policy.evaluate({ ...COMMAND, args: { command } }).effect;
    expect(effectOf("git status")).toBe("allow");
    expect(effectOf("git log --output=file")).toBe("allow");
    expect(effectOf("git status; rm -rf /")).toBe("deny");
  });
});
