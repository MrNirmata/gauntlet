import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { findCommand, runCommand } from "../../src/base/command.ts";
import { synthesize, writeDataset } from "../../src/market/index.ts";
import { commands } from "../../src/research/cli.ts";

let dir: string;

async function gauntlet(...argv: string[]) {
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
    cwd: dir,
    env: {},
    signal: new AbortController().signal,
    clock: new VirtualClock(1_800_000_000_000),
  });
  return { code, out, err };
}

const study = {
  name: "small",
  dataset: "data",
  ledger: "ledger",
  strategies: [
    {
      name: "reversal",
      grid: { lookback: [2, 6], every: [8], volatilityWindow: [48] },
    },
    {
      name: "xs-momentum",
      grid: { lookback: [24, 48], every: [24], volatilityWindow: [48] },
    },
  ],
  splits: {
    mode: "anchored",
    trainBars: 100,
    testBars: 200,
    purgeBars: 0,
    holdoutShare: 0.2,
  },
  costs: {
    takerFee: 0.00045,
    makerFee: 0,
    halfSpread: 0.0002,
    impact: 0.01,
    funding: true,
  },
  seed: 3,
};

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "research-"));
  const { input } = synthesize({
    process: { kind: "gbm", drift: 0, volatility: 0.8 },
    seed: 1,
    symbols: ["BTC", "ETH", "SOL"],
    bars: 700,
  });
  await writeDataset(path.join(dir, "data"), input);
  await writeFile(path.join(dir, "study.json"), JSON.stringify(study));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

describe("gauntlet research", () => {
  it("runs a study, writes its files, and exits 1 when nothing passed", async () => {
    const { code, out } = await gauntlet(
      "research",
      "run",
      "study.json",
      "--json",
    );
    expect(code).toBe(1);
    const answer = JSON.parse(out) as {
      passed: boolean;
      bundles: { strategy: string; trials: number; failed: string[] }[];
    };
    expect(answer.passed).toBe(false);
    expect(answer.bundles.map((item) => item.trials)).toEqual([6, 6]);
    expect((await readdir(path.join(dir, "results"))).sort()).toEqual([
      "bundles",
      "equity.csv",
      "gates.csv",
      "report.md",
      "trials.csv",
    ]);
  });

  it("writes the same bytes when it runs again", async () => {
    const file = path.join(dir, "results/bundles/reversal.json");
    const before = await readFile(file, "utf8");
    await gauntlet("research", "run", "study.json");
    expect(await readFile(file, "utf8")).toBe(before);
  });

  it("verifies the results, and exits 1 after an edit", async () => {
    expect((await gauntlet("research", "verify", "study.json")).code).toBe(0);
    expect(
      (await gauntlet("research", "verify", "study.json", "--without-ledger"))
        .code,
    ).toBe(0);
    const file = path.join(dir, "results/bundles/reversal.json");
    const text = await readFile(file, "utf8");
    await writeFile(file, text.replace('"passed":false', '"passed":true'));
    const { code, out } = await gauntlet("research", "verify", "study.json");
    expect(code).toBe(1);
    expect(out).toContain("reversal: differs");
    expect(out).toContain("xs-momentum: the same");
    await writeFile(file, "{}");
    expect((await gauntlet("research", "verify", "study.json")).code).toBe(2);
    await writeFile(file, text);
  });

  it("shows the verdicts and the ledger", async () => {
    const report = await gauntlet(
      "research",
      "report",
      "results",
      "--strategy",
      "reversal",
    );
    expect(report.code).toBe(1);
    expect(report.out).toContain("FAIL  deflated-sharpe");
    expect(report.out).not.toContain("xs-momentum");
    const trials = await gauntlet("research", "trials", "ledger", "--json");
    const { count, holdouts } = JSON.parse(trials.out) as {
      count: number;
      holdouts: unknown[];
    };
    expect(count).toBe(6);
    expect(holdouts).toEqual([]);
  });

  it("tests every configuration for leaks", async () => {
    const { code, out } = await gauntlet(
      "research",
      "leakage",
      "study.json",
      "--cuts",
      "2",
    );
    expect(code).toBe(0);
    expect(out.trim().split("\n")).toHaveLength(7);
  });

  it("calibrates on the markets it is told to", async () => {
    const { code, out } = await gauntlet(
      "research",
      "calibrate",
      "--scenario",
      "noise-0.5",
      "--seeds",
      "2",
      "--json",
    );
    expect(code).toBe(0);
    const { scenarios } = JSON.parse(out) as {
      scenarios: { passed: number }[];
    };
    expect(scenarios).toHaveLength(1);
  }, 30_000);

  it("exits 2 on a question that cannot be asked", async () => {
    for (const argv of [
      ["run", "missing.json"],
      ["run"],
      ["report", "nowhere"],
      ["trials", "nowhere"],
      ["leakage", "study.json", "--cuts", "0"],
      ["calibrate", "--scenario", "wish"],
      ["calibrate", "--seeds", "1.5"],
    ]) {
      const { code, err } = await gauntlet("research", ...argv);
      expect(code, argv.join(" ")).toBe(2);
      expect(err, argv.join(" ")).not.toBe("");
    }
    expect(await readdir(dir)).not.toContain("nowhere");
  });
});
