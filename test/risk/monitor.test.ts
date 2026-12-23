import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { fixed } from "../../src/base/fixed.ts";
import { MetricRegistry } from "../../src/base/metrics.ts";
import { Prng } from "../../src/base/prng.ts";
import { killFileOf, writeKillRequest } from "../../src/risk/kill-file.ts";
import { runMonitor } from "../../src/risk/monitor.ts";
import type { ReturnPanel } from "../../src/risk/returns.ts";
import { config, DAY, type Desk, desk, pass, START } from "./desk.ts";

function killFile(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "risk-"));
  return killFileOf(path.join(directory, "journal/"));
}

// Files are read in real time, and the clock of the test does not wait.
async function until(d: Desk, done: () => boolean): Promise<void> {
  for (let tries = 0; tries < 500 && !done(); tries += 1) {
    await d.clock.advance(100);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  expect(done()).toBe(true);
}

describe("the monitor", () => {
  it("finds a limit that the market broke, without an order", async () => {
    const metrics = new MetricRegistry();
    const d = await desk({
      config: config({ maxPositionNotional: fixed(6000) }),
      gate: { metrics },
    });
    await pass(d.clock, d.gate.submit(d.order({ size: fixed("0.1") })));
    const stop = new AbortController();
    const running = runMonitor(d.gate, {
      clock: d.clock,
      intervalMs: 1000,
      signal: stop.signal,
    });
    await d.clock.advance(3000);
    expect(await d.records("breach")).toEqual([]);
    d.price("BTC", 61_000);
    await d.clock.advance(3000);
    const breaches = await d.records("breach");
    // Once, and not every second.
    expect(breaches).toHaveLength(1);
    expect(breaches[0]?.data).toMatchObject({
      findings: [{ check: "position-notional", observed: "6100" }],
    });
    expect(metrics.expose()).toContain(
      'gauntlet_risk_breached{check="position-notional"} 1',
    );
    expect(metrics.expose()).toContain("gauntlet_risk_kill_engaged 0");
    d.price("BTC", 50_000);
    await d.clock.advance(3000);
    expect((await d.records("breach")).at(-1)?.data).toEqual({ findings: [] });
    stop.abort();
    await running;
  });

  it("engages the switch on a loss that nobody trades on", async () => {
    const d = await desk({ config: config({ maxDailyLoss: fixed(500) }) });
    await pass(d.clock, d.gate.submit(d.order({ size: fixed("0.1") })));
    const stop = new AbortController();
    const running = runMonitor(d.gate, {
      clock: d.clock,
      intervalMs: 1000,
      signal: stop.signal,
    });
    d.price("BTC", 44_000);
    expect(d.gate.killState().engaged).toBe(false);
    await d.clock.advance(2000);
    expect(d.gate.killState().engaged).toBe(true);
    stop.abort();
    await running;
  });

  it("does what a kill file says, also when it cannot be read", async () => {
    for (const write of [
      (file: string) => writeKillRequest(file, { by: "bob", reason: "stop" }),
      async (file: string) => writeFileSync(file, "{ not json"),
    ]) {
      const d = await desk();
      const file = killFile();
      const stop = new AbortController();
      const running = runMonitor(d.gate, {
        clock: d.clock,
        intervalMs: 1000,
        signal: stop.signal,
        killFile: file,
      });
      await d.clock.advance(1000);
      expect(d.gate.killState().engaged).toBe(false);
      await write(file);
      await until(d, () => d.gate.killState().engaged && !existsSync(file));
      expect(["bob", "nobody"]).toContain(d.gate.killState().by);
      expect(await d.records("kill")).toHaveLength(1);
      stop.abort();
      await running;
    }
  });

  it("is refused when it would look less often than prices may be old", async () => {
    const d = await desk();
    const { signal } = new AbortController();
    await expect(
      runMonitor(d.gate, { clock: d.clock, intervalMs: 5001, signal }),
    ).rejects.toMatchObject({ code: "invalid-argument" });
  });
});

describe("the value at risk in the gate", () => {
  const history = (t: number, length = 600): ReturnPanel => {
    const prng = new Prng(4);
    return {
      intervalMs: DAY,
      t,
      symbols: ["BTC", "ETH"],
      length,
      returns: [0.02, 0.03].map((deviation) =>
        Float64Array.from({ length }, () => prng.normal(0, deviation)),
      ),
    };
  };
  const detail = (d: Desk, symbol = "BTC", price = 50_000) =>
    d.gate
      .check(d.order({ symbol, price: fixed(price), size: fixed("0.2") }))
      .findings.find((item) => item.check === "portfolio-var")?.detail ?? "";

  it("comes from the history, and from an assumed move without one", async () => {
    const d = await desk();
    expect(detail(d)).toContain("assumed to lose 25%");
    await d.gate.useHistory(history(START - 1000));
    expect(detail(d)).toContain("the worse of parametric");
    expect(detail(d, "SOL", 100)).toContain("SOL without a usable history");
    // The history is in the journal, so the next gate has it.
    const again = await d.restart();
    const { detail: found } =
      again
        .check(d.order())
        .findings.find((item) => item.check === "portfolio-var") ?? {};
    expect(found).toContain("the worse of parametric");
  });

  it("does not trust a history that is short, old, or from the future", async () => {
    for (const panel of [
      history(START - 1000, 249),
      history(START - 2 * DAY - 1),
      history(START + 1),
    ]) {
      const d = await desk({ gate: { history: panel } });
      expect(detail(d)).toContain("BTC without a usable history");
    }
  });
});
