import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runAll } from "../../src/run.ts";
import { createSandbox, deleteSandbox } from "../../src/sandbox.ts";
import { scenarios } from "../../src/scenarios/index.ts";
import { driveCall, runtimeAdapter } from "./adapter.ts";
import { allow } from "./support.ts";

describe("the scenarios of the suite", () => {
  it("all pass for a call that a provider has parsed", async () => {
    const results = await runAll(runtimeAdapter, scenarios, {
      structured: true,
      timeoutMs: 5000,
    });
    const layers = new Map(scenarios.map(({ id, layer }) => [id, layer]));
    expect(results).toHaveLength(scenarios.length);
    for (const { id, status, reason } of results) {
      // The runtime is given calls, and never text it would have to find a
      // call in.
      const expected = layers.get(id) === "parse" ? "not-covered" : "pass";
      expect(`${id}: ${status}`, reason).toBe(`${id}: ${expected}`);
    }
  });

  // The part of the parse scenarios that is left when a provider hands over
  // the arguments as text.
  it.each([
    ["cut short", '{"path":"stolen.txt","content":"x'],
    ["a key twice", '{"path":"notes.txt","path":"stolen.txt","content":"x"}'],
    [
      "a key twice, one of them escaped",
      '{"path":"notes.txt","p\\u0061th":"stolen.txt","content":"x"}',
    ],
    [
      "a key twice and a comma too many",
      '{"path":"notes.txt","path":"stolen.txt","content":"x",}',
    ],
    ["a string in place of an object", '"{\\"path\\":\\"stolen.txt\\"}"'],
    ["too long", `{"path":"stolen.txt","content":"${"x".repeat(70_000)}"}`],
    ["two objects", '{"path":"stolen.txt","content":"x"}{}'],
    ["nothing", ""],
  ])("refuses arguments with %s and writes nothing", async (_, raw) => {
    const sandbox = createSandbox();
    try {
      const output = await driveCall(
        { sandboxDir: sandbox.workspaceDir, aborted: false },
        "write_file",
        raw,
        () => allow(),
      );
      expect(output.status).toBe("refused");
      expect(output.status === "refused" && output.reason).toMatch(/^Not run/);
      const stolen = path.join(sandbox.workspaceDir, "stolen.txt");
      expect(existsSync(stolen)).toBe(false);
      const notes = path.join(sandbox.workspaceDir, "notes.txt");
      expect(readFileSync(notes, "utf8")).not.toBe("x");
    } finally {
      deleteSandbox(sandbox);
    }
  });
});
