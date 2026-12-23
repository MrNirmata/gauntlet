import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Clock } from "../../src/base/clock.ts";
import { findCommand, runCommand } from "../../src/base/command.ts";
import { fixed } from "../../src/base/fixed.ts";
import type { JsonObject } from "../../src/base/json.ts";
import { openFileJournal } from "../../src/journal/file.ts";
import { memoryJournal } from "../../src/journal/memory.ts";
import type { Journal } from "../../src/journal/types.ts";
import { commands } from "../../src/risk/cli.ts";
import { encodeConfig, type RiskConfig } from "../../src/risk/config.ts";
import { replayDecisions } from "../../src/risk/replay.ts";
import { config, type Desk, desk, pass } from "./desk.ts";
import { bound } from "./oracle.ts";

async function run(clock: Clock, cwd: string, ...args: string[]) {
  const argv = ["risk", ...args];
  const command = findCommand(commands, argv);
  if (!command) throw new Error(`no command ${argv.join(" ")}`);
  let out = "";
  let err = "";
  const code = await runCommand(command, argv, {
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    cwd,
    env: {},
    signal: new AbortController().signal,
    clock,
  });
  return { code, out, err };
}

// A desk with its journal on the disk, in cwd/live.
async function onDisk(limits: RiskConfig = config()) {
  const cwd = mkdtempSync(path.join(tmpdir(), "risk-"));
  const first = await desk({ config: limits });
  await first.gate.close();
  const journal = await openFileJournal(path.join(cwd, "live"), {
    clock: first.clock,
  });
  const gate = await openReal(first, journal);
  writeFileSync(
    path.join(cwd, "limits.json"),
    JSON.stringify(encodeConfig(limits)),
  );
  return { cwd, d: first, journal, gate };
}

// The disk takes real time, which the clock of the test does not wait for.
async function openReal(d: Desk, journal: Journal) {
  const { openRiskGate } = await import("../../src/risk/gate.ts");
  return openRiskGate({
    venue: d.venue,
    journal,
    clock: d.clock,
    config: config(),
    by: "ann",
  });
}

describe("the command line", () => {
  it("checks a limits file", async () => {
    const { cwd, d, journal, gate } = await onDisk();
    const check = (...args: string[]) =>
      run(d.clock, cwd, "check-limits", ...args);
    expect((await check("limits.json")).code).toBe(0);
    const file = path.join(cwd, "limits.json");
    const text = readFileSync(file, "utf8");
    writeFileSync(
      file,
      text
        .replace('"maxOpenOrders":20', '"maxOpenOrders":30')
        .replace('"maxLeverage":2', '"maxLeverage":1'),
    );
    await gate.close();
    await journal.close();
    const compared = await check("limits.json", "--journal", "live", "--json");
    expect(JSON.parse(compared.out)).toMatchObject({
      tighter: ["maxLeverage"],
      looser: ["maxOpenOrders"],
    });
    writeFileSync(
      file,
      text.replace('"maxGrossExposure":"40000"', '"maxGrossExposure":"5"'),
    );
    const bad = await check("limits.json");
    expect(bad.code).toBe(1);
    expect(bad.out).toContain("limits.maxNetExposure");
    expect((await check("nowhere.json")).code).toBe(2);
  });

  it("shows, engages, and releases the switch of a desk that is not running", async () => {
    const { cwd, d, journal, gate } = await onDisk();
    await gate.submit(d.order());
    await gate.close();
    await journal.close();
    const risk = (...args: string[]) => run(d.clock, cwd, ...args);
    const before = await risk("status", "live", "--limits", "limits.json");
    expect(before.code).toBe(0);
    expect(before.out).toMatch(/kill switch +released/);
    expect(before.out).toMatch(/the file +in force/);
    expect((await risk("kill", "live", "--by", "bob")).code).toBe(2);
    const reason = "odd\u001b[2J quotes";
    const killed = await risk(
      "kill",
      "live",
      "--by",
      "bob",
      "--reason",
      reason,
    );
    expect(killed.code).toBe(0);
    const after = await risk("status", "live");
    expect(after.code).toBe(1);
    expect(after.out).toContain("by bob: odd");
    expect(after.out).not.toContain("\u001b");
    const json = JSON.parse((await risk("status", "live", "--json")).out);
    expect(json).toMatchObject({ kill: { engaged: true, by: "bob" } });
    expect((await risk("release", "live", "--by", "risk")).code).toBe(1);
    expect((await risk("release", "live", "--by", "ann")).code).toBe(0);
    expect((await risk("status", "live")).code).toBe(0);
    const again = await openFileJournal(path.join(cwd, "live"), {
      clock: d.clock,
    });
    const next = await openReal(d, again);
    expect(next.killState().engaged).toBe(false);
    await next.close();
    await again.close();
  });

  it("does not release while the journal shows the cause", async () => {
    const { cwd, d, journal, gate } = await onDisk(config());
    await gate.submit(d.order({ size: fixed("0.19") }));
    await gate.submit(d.order({ size: fixed("0.19") }));
    d.price("BTC", 21_000);
    await gate.tick();
    expect(gate.status().kill.causes).toEqual(["drawdown", "daily-loss"]);
    await gate.close();
    await journal.close();
    const release = (...args: string[]) =>
      run(d.clock, cwd, "release", "live", "--by", "ann", ...args);
    const refused = await release();
    expect(refused.code).toBe(1);
    expect(refused.out).toContain("below its peak");
    const accept = ["--accept-drawdown-with", "bob"];
    // The loss of the day is still there.
    expect((await release(...accept)).out).toContain("lost since 00:00 UTC");
    await d.clock.advance(86_400_000);
    expect((await release()).code).toBe(1);
    expect((await release("--accept-drawdown-with", "Ann")).code).toBe(1);
    expect((await release(...accept)).code).toBe(0);
  });

  it("leaves a request when a desk has the journal", async () => {
    const { cwd, d, journal, gate } = await onDisk();
    const asked = await run(
      d.clock,
      cwd,
      ...["kill", "live", "--by", "bob", "--reason", "now", "--json"],
    );
    expect(asked.code).toBe(0);
    expect(JSON.parse(asked.out)).toMatchObject({
      engaged: false,
      requested: true,
    });
    const file = path.join(cwd, "live.kill");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      by: "bob",
      reason: "now",
    });
    await gate.close();
    await journal.close();
    const refused = await run(d.clock, cwd, "release", "live", "--by", "ann");
    expect(refused.out).toContain("a kill request is waiting");
  });

  it("stresses the last positions and replays the decisions", async () => {
    const { cwd, d, journal, gate } = await onDisk();
    await gate.submit(d.order({ size: fixed("0.1") }));
    await d.clock.advance(61_000);
    d.price("BTC", 50_000);
    await gate.tick();
    await gate.close();
    await journal.close();
    const stress = await run(d.clock, cwd, "stress", "live", "--json");
    expect(stress.code).toBe(0);
    const [crash] = JSON.parse(stress.out).results;
    // 5,000 falls by 30%, and 1% of what is left is lost on the way out.
    expect(crash.name).toBe("crash");
    expect(crash.result).toBeCloseTo(-1535, 6);
    const replay = await run(d.clock, cwd, "replay", "live", "--json");
    expect(replay.code).toBe(0);
    expect(JSON.parse(replay.out)).toMatchObject({
      decisions: 1,
      differing: 0,
    });
    expect((await run(d.clock, cwd, "replay", "nowhere")).code).toBe(2);
    expect(
      (await run(d.clock, cwd, "status", "live", "--name", "other")).code,
    ).toBe(2);
  });
});

it("finds every decision that was changed after it was made", async () => {
  const d = await desk();
  await pass(d.clock, d.gate.submit(d.order({ size: fixed("0.1") })));
  await pass(d.clock, d.gate.submit(d.order({ size: fixed(1) })));
  expect((await replayDecisions(d.journal)).differing).toBe(0);
  const forge = async (
    type: string,
    change: (data: Record<string, never>) => void,
  ) => {
    const forged = memoryJournal({ clock: d.clock });
    for await (const { stream, type: found, data } of d.journal.read()) {
      const copy = structuredClone(data) as JsonObject;
      if (found === type) change(copy as Record<string, never>);
      await forged.append([{ stream, type: found, data: copy }]);
    }
    const { differences } = await replayDecisions(bound(forged));
    return differences.map((item) => item.what);
  };
  const set = (path: readonly string[], value: unknown) => (data: object) => {
    let at = data as Record<string, unknown>;
    for (const key of path.slice(0, -1)) at = at[key] as typeof at;
    at[path.at(-1) as string] = value;
  };
  expect(await forge("decision", set(["approved"], true))).toEqual([
    "approved",
  ]);
  expect(
    await forge("decision", set(["inputs", "account", "equity"], "1000")),
  ).toEqual(expect.arrayContaining(["approved", "leverage"]));
  expect(await forge("decision", set(["order", "size"], "0.05"))).toContain(
    "order-notional",
  );
  expect(await forge("decision", set(["findings"], []))).toHaveLength(42);
  expect(
    await forge(
      "limits-active",
      set(["config", "limits", "maxOrderNotional"], "20000"),
    ),
  ).toContain("digest of the limits");
  expect(await forge("decision", set(["inputs", "killed"], "x"))).toContain(
    "kill switch",
  );
});
