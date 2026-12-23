import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { CheckedTest } from "../../src/policy/check.ts";
import { loadPolicy, loadTests, type Policy } from "../../src/policy/engine.ts";
import { formatSource } from "../../src/policy/format.ts";
import { type InventoryTool, lint } from "../../src/policy/lint.ts";
import { fileLoader } from "../../src/policy/load.ts";
import { Report } from "../../src/policy/source.ts";
import { runTests } from "../../src/policy/testing.ts";

const DIR = path.resolve(import.meta.dirname, "../../examples/policies");
const FILES = readdirSync(DIR).filter((name) => name.endsWith(".policy"));
const POLICIES = FILES.filter(
  (name) => !name.endsWith(".test.policy") && name !== "secrets.policy",
);

function load(name: string): Policy {
  const result = loadPolicy(path.join(DIR, name), fileLoader());
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  return result.policy;
}

describe("the example policies", () => {
  it.each(POLICIES)("%s passes its tests, and no mutant lives", (name) => {
    const policy = load(name);
    const beside = path.join(DIR, name.replace(".policy", ".test.policy"));
    const tests: CheckedTest[] = [...policy.compiled.program.tests];
    if (existsSync(beside)) {
      const loaded = loadTests(beside, fileLoader(), policy);
      expect(loaded.diagnostics).toEqual([]);
      tests.push(...loaded.tests);
    }
    const report = runTests(policy, tests);
    expect(report.results.filter((item) => !item.ok)).toEqual([]);
    expect(report.uncovered).toEqual([]);
    expect(report.mutation?.survivors).toEqual([]);
  });

  it.each(POLICIES)("%s has nothing to warn about", (name) => {
    const inventory = path.join(DIR, name.replace(".policy", ".tools.json"));
    const tools: InventoryTool[] | undefined = existsSync(inventory)
      ? JSON.parse(readFileSync(inventory, "utf8"))
      : undefined;
    expect(lint(load(name), tools)).toEqual([]);
  });

  it.each(FILES)("%s is formatted", (name) => {
    const id = path.join(DIR, name);
    const text = readFileSync(id, "utf8");
    expect(formatSource({ id, text }, new Report())).toBe(text);
  });
});
