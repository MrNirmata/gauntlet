import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decode } from "../../src/base/decode.ts";
import { fixed } from "../../src/base/fixed.ts";
import type { JsonObject } from "../../src/base/json.ts";
import { Prng } from "../../src/base/prng.ts";
import {
  configDecoder,
  configDigest,
  encodeConfig,
  inconsistencies,
  loadRiskConfig,
  type RiskConfig,
} from "../../src/risk/config.ts";
import { compareConfigs, tightenedBy } from "../../src/risk/limit-changes.ts";
import type { RiskLimits } from "../../src/risk/types.ts";
import { config, DAY, desk, pass } from "./desk.ts";

const base = config();

function write(change: (file: JsonObject) => unknown): string {
  const file = structuredClone(encodeConfig(base));
  const directory = mkdtempSync(path.join(tmpdir(), "risk-"));
  const target = path.join(directory, "limits.json");
  writeFileSync(target, JSON.stringify(change(file) ?? file));
  return target;
}

const limitsWith = (changes: Partial<RiskLimits>): RiskConfig => ({
  ...base,
  limits: { ...base.limits, ...changes },
});

describe("the limits file", () => {
  it("reads the example, which refuses what an account that size should not do", async () => {
    const example = await loadRiskConfig("examples/risk/limits.json");
    const d = await desk({ config: example });
    const small = d.order({ size: fixed("0.04"), price: fixed(50_050) });
    expect((await pass(d.clock, d.gate.submit(small))).order?.status).toBe(
      "filled",
    );
    const large = d.gate.check(d.order({ size: fixed("0.06") }));
    expect(large.approved).toBe(false);
  });

  it("comes back the same from the form it is written in", () => {
    const again = decode(configDecoder, encodeConfig(base));
    expect(again).toEqual(base);
    expect(configDigest(again)).toBe(configDigest(base));
    expect(configDigest(limitsWith({ maxOpenOrders: 21 }))).not.toBe(
      configDigest(base),
    );
  });

  it("is refused with a field too many, one too few, or a wrong value", async () => {
    const limits = (file: JsonObject) => file.limits as Record<string, unknown>;
    const settings = (file: JsonObject) =>
      file.settings as Record<string, unknown>;
    const bad: ((file: JsonObject) => void)[] = [
      (file) => {
        limits(file).maxOrderNotionl = "5";
      },
      (file) => {
        delete limits(file).maxDrawdown;
      },
      (file) => {
        limits(file).maxOrderNotional = "5,000";
      },
      (file) => {
        limits(file).maxOrderNotional = "-1";
      },
      (file) => {
        limits(file).maxOrderNotional = "1e5";
      },
      (file) => {
        limits(file).maxDrawdown = 0;
      },
      (file) => {
        limits(file).maxDrawdown = null;
      },
      (file) => {
        limits(file).maxMarketAgeMs = "0ms";
      },
      (file) => {
        settings(file).minReturns = 20;
      },
      (file) => {
        settings(file).flattenOnKill = "false";
      },
    ];
    for (const [index, change] of bad.entries()) {
      await expect(
        loadRiskConfig(write(change)),
        `${index}`,
      ).rejects.toMatchObject({ code: "invalid-config" });
    }
    await expect(loadRiskConfig(write(() => undefined))).resolves.toEqual(base);
  });

  it("names every pair of limits that cannot both be meant", () => {
    const paths = (changed: RiskConfig) =>
      inconsistencies(changed).map((problem) => problem.path);
    expect(paths(base)).toEqual([]);
    expect(paths(limitsWith({ maxPositionNotional: fixed(50_000) }))).toEqual([
      "limits.maxPositionNotional",
    ]);
    expect(paths(limitsWith({ maxOrderNotional: fixed(20_001) }))).toEqual([
      "limits.maxOrderNotional",
    ]);
    expect(paths(limitsWith({ maxNetExposure: fixed(40_001) }))).toEqual([
      "limits.maxNetExposure",
    ]);
    expect(paths(limitsWith({ priceCollar: 0.01 }))).toEqual([
      "settings.flattenSlippage",
    ]);
    expect(paths(limitsWith({ maxLeverage: 10 }))).toEqual([
      "limits.minLiquidationDistance",
    ]);
    const crash = base.scenarios[0];
    if (crash === undefined) throw new Error("no scenario");
    expect(paths({ ...base, scenarios: [crash, crash] })).toEqual([
      "scenarios[1].name",
    ]);
  });
});

describe("a change of limits", () => {
  it("holds at once where it is tighter and waits a day where it is looser", async () => {
    const d = await desk();
    const mixed = limitsWith({ maxOpenOrders: 5, maxLeverage: 3 });
    await d.gate.proposeLimits(mixed, "ann");
    expect(d.gate.limits).toMatchObject({ maxOpenOrders: 5, maxLeverage: 2 });
    await d.clock.advance(DAY - 1);
    await d.gate.tick();
    expect(d.gate.limits.maxLeverage).toBe(2);
    await d.clock.advance(1);
    await d.gate.tick();
    expect(d.gate.limits).toEqual(mixed.limits);
    expect(d.gate.limitsDigest).toBe(configDigest(mixed));
    expect(d.gate.check(d.order()).limitsDigest).toBe(configDigest(mixed));
    expect((await d.records("limits-proposed"))[0]?.data).toMatchObject({
      by: "ann",
      looser: ["maxLeverage"],
    });
  });

  it("is approved by a second person, and by nobody else", async () => {
    const d = await desk();
    const looser = limitsWith({ maxOpenOrders: 50 });
    const { pending } = await d.gate.proposeLimits(looser, "ann");
    const digest = pending?.digest ?? "";
    for (const name of ["ann", "ANN", "a n n", "risk", ""]) {
      await expect(d.gate.approveLimits(digest, name), name).rejects.toThrow();
    }
    await expect(d.gate.approveLimits("other", "bob")).rejects.toMatchObject({
      code: "not-found",
    });
    expect(d.gate.limits.maxOpenOrders).toBe(20);
    await d.gate.approveLimits(digest, "bob");
    expect(d.gate.limits.maxOpenOrders).toBe(50);
  });

  it("goes through the same rule when a gate opens with another file", async () => {
    const d = await desk();
    const looser = limitsWith({ maxOpenOrders: 50 });
    const again = await d.restart({ config: looser });
    expect(again.limits.maxOpenOrders).toBe(20);
    expect(again.status().pendingLimits?.looser).toEqual(["maxOpenOrders"]);
    // Opening again does not start the day again.
    await d.clock.advance(DAY / 2);
    const third = await d.restart({ config: looser });
    await d.clock.advance(DAY / 2);
    await third.tick();
    expect(third.limits.maxOpenOrders).toBe(50);
  });

  it("does not leave an older loosening waiting behind a tightening", async () => {
    const d = await desk();
    await d.gate.proposeLimits(limitsWith({ maxOpenOrders: 50 }), "ann");
    await d.gate.proposeLimits(limitsWith({ maxOpenOrders: 10 }), "bob");
    await d.clock.advance(2 * DAY);
    await d.gate.tick();
    expect(d.gate.limits.maxOpenOrders).toBe(10);
  });

  it("stops an approval that was made under the limits before", async () => {
    const d = await desk();
    const racing = d.gate.submit(d.order({ size: fixed("0.1") }));
    const tighter = d.gate.proposeLimits(
      limitsWith({ maxOrderNotional: fixed(1000) }),
      "ann",
    );
    const { decision, order } = await pass(d.clock, racing);
    await tighter;
    expect(decision.approved).toBe(false);
    expect(order).toBeUndefined();
    expect(d.venue.account().positions).toEqual([]);
  });

  it("gives a consistent file whatever two consistent files are mixed", () => {
    const seed = 11;
    const prng = new Prng(seed);
    const draw = (): RiskConfig => {
      const sorted = Array.from({ length: 4 }, () => prng.between(100, 90_000))
        .sort((a, b) => a - b)
        .map((value) => fixed(value.toFixed(2)));
      const leverage = prng.between(0.5, 10);
      const collar = prng.between(0.01, 0.2);
      return config(
        {
          maxOrderNotional: sorted[0] ?? fixed(1),
          maxPositionNotional: sorted[1] ?? fixed(1),
          maxNetExposure: sorted[2] ?? fixed(1),
          maxGrossExposure: sorted[3] ?? fixed(1),
          maxLeverage: leverage,
          minLiquidationDistance: prng.between(0.01, 0.99) / leverage,
          priceCollar: collar,
        },
        {
          concentrationFloor: sorted[prng.int(4)] ?? fixed(1),
          flattenSlippage: collar * prng.between(0.1, 1),
        },
      );
    };
    for (let round = 0; round < 500; round += 1) {
      const [active, proposed] = [draw(), draw()];
      const where = `seed ${seed}, round ${round}`;
      const mixed = tightenedBy(active, proposed);
      expect(inconsistencies(mixed), where).toEqual([]);
      expect(compareConfigs(active, mixed).looser, where).toEqual([]);
      expect(compareConfigs(mixed, proposed).tighter, where).toEqual([]);
    }
  });
});
