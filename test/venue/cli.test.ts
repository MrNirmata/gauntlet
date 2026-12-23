import { describe, expect, it } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { findCommand, runCommand } from "../../src/base/command.ts";
import { commands } from "../../src/venue/cli.ts";

async function gauntlet(
  ...argv: string[]
): Promise<{ code: number; out: string; err: string }> {
  const command = findCommand(commands, argv);
  if (!command) throw new Error("no such command");
  let out = "";
  let err = "";
  const code = await runCommand(command, argv, {
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    cwd: "/",
    env: {},
    signal: new AbortController().signal,
    clock: new VirtualClock(0),
  });
  return { code, out, err };
}

describe("gauntlet venue", () => {
  it("runs the market of agents, and the same seed gives the same digest", async () => {
    const [first, second] = [
      await gauntlet("venue", "sim", "--minutes", "5", "--seed", "a", "--json"),
      await gauntlet("venue", "sim", "--minutes", "5", "--seed", "a", "--json"),
    ];
    expect(first.code).toBe(0);
    expect(second.out).toBe(first.out);
    const summary = JSON.parse(first.out) as Record<string, unknown>;
    expect(summary).toMatchObject({
      conserved: true,
      replayed: true,
      minutes: 5,
    });
    expect(summary.trades).toBeGreaterThan(50);
    expect(summary.quotedShare).toBeGreaterThan(0.9);
  });

  it("prints a seed that would move the cursor as text", async () => {
    const { out } = await gauntlet(
      "venue",
      "sim",
      "--minutes",
      "1",
      "--seed",
      "\u001b[2J",
    );
    expect(out).toContain("seed \\u001b[2J");
  });

  it("measures all three layers", async () => {
    const { code, out } = await gauntlet(
      "venue",
      "bench",
      "--orders",
      "2000",
      "--json",
    );
    expect(code).toBe(0);
    const { results } = JSON.parse(out) as {
      results: { operations: number; crossed: number }[];
    };
    expect(results).toHaveLength(3);
    for (const { operations, crossed } of results) {
      expect(operations).toBeGreaterThanOrEqual(2000);
      expect(crossed).toBeGreaterThan(100);
    }
  });

  it("exits 2 on a value out of range", async () => {
    for (const argv of [
      ["sim", "--minutes", "0"],
      ["sim", "--volatility", "2"],
      ["sim", "--symbol", "DOGE"],
      ["bench", "--orders", "1.5"],
    ]) {
      expect((await gauntlet("venue", ...argv)).code, argv.join(" ")).toBe(2);
    }
  });
});
