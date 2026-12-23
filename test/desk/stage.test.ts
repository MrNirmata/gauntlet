import { describe, expect, it } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { digest } from "../../src/base/json.ts";
import { checkDeskConfig } from "../../src/desk/config.ts";
import { encodeDeskEvent } from "../../src/desk/events.ts";
import { demote, promote } from "../../src/desk/stage.ts";
import { readDeskState } from "../../src/desk/state.ts";
import type { DeskConfig, Stage } from "../../src/desk/types.ts";
import { type Journal, memoryJournal } from "../../src/journal/index.ts";
import { HOUR_MS } from "../../src/market/index.ts";
import type { EvidenceBundle } from "../../src/research/index.ts";
import {
  BUNDLE_DATASET,
  bundleFor,
  deskConfig,
  deskEvents,
} from "./support.ts";

const START = Date.UTC(2025, 5, 1);
const config = deskConfig({ dataset: BUNDLE_DATASET });

function setup() {
  const clock = new VirtualClock(START);
  const journal = memoryJournal({ clock, id: "stage" });
  const up = (
    evidence: unknown = bundleFor(config, START),
    more: { by?: string; reason?: string; config?: DeskConfig } = {},
  ) =>
    promote({
      journal,
      clock,
      config,
      evidence,
      by: "Ann Lee",
      reason: "the study holds up",
      ...more,
    });
  return { clock, journal, up };
}

async function stageOf(journal: Journal): Promise<Stage> {
  return (await readDeskState(journal, "desk:test", config)).stage;
}

// Bars in shadow, each as far from what was expected as asked.
async function shadowed(
  { clock, journal }: ReturnType<typeof setup>,
  bars: number,
  distance: number,
): Promise<void> {
  for (let bar = 0; bar < bars; bar += 1) {
    await clock.advance(HOUR_MS);
    await journal.append([
      encodeDeskEvent("desk:test", {
        type: "outcome",
        t: clock.now(),
        bar: clock.now(),
        realized: distance * (bar % 2 === 0 ? 1 : -1),
        expected: 0,
        expectedCost: 0,
        counted: true,
        funding: 0n as never,
      }),
    ]);
  }
}

describe("promotion", () => {
  it("goes one stage at a time and stops at paper", async () => {
    const world = setup();
    expect(await world.up()).toMatchObject({ changed: true, to: "shadow" });
    await shadowed(world, 30, 0.001);
    expect(await world.up()).toMatchObject({ changed: true, to: "paper" });
    expect(await stageOf(world.journal)).toBe("paper");
    await expect(world.up()).rejects.toThrow(/nothing above paper/);
    const stages = await deskEvents(world.journal, "stage");
    expect(stages).toMatchObject([
      { from: "research", to: "shadow", by: "Ann Lee", cause: "person" },
      { from: "shadow", to: "paper", reason: "the study holds up" },
    ]);
    // 10% a year of 8,760 hours.
    expect(stages[0]?.expectation?.returnPerBar).toBeCloseTo(0.1 / 8760, 12);
  });

  const other = (changes: Partial<EvidenceBundle>) =>
    bundleFor(config, START, changes);
  const sealed = bundleFor(config, START);
  const cases: [string, unknown, string[]][] = [
    ["was changed after it was sealed", { ...sealed, trials: 2 }, ["digest"]],
    [
      "was made to pass after it was sealed",
      { ...other({ passed: false }), passed: true },
      ["digest"],
    ],
    ["did not pass", other({ passed: false }), ["passed"]],
    [
      "says it passed and has a gate that did not",
      other({
        gates: [
          { gate: "dsr", passed: false, observed: 0, required: "1", why: "x" },
        ],
      }),
      ["passed"],
    ],
    ["is for another strategy", other({ strategy: "reversal" }), ["strategy"]],
    [
      "is for other parameters",
      other({ params: { ...config.strategy.params, lookback: 25 } }),
      ["parameters"],
    ],
    [
      "is from other data",
      other({ dataset: { ...sealed.dataset, files: { "a.bin": "01" } } }),
      ["dataset"],
    ],
    ["is too old", bundleFor(config, START - 91 * 24 * HOUR_MS), ["age"]],
    ["is from the future", bundleFor(config, START + 1), ["age"]],
    ["has no return in it", other({ metrics: {} }), ["metrics"]],
    ["is no bundle", { passed: true }, ["evidence"]],
    [
      "is wrong in several ways",
      other({ passed: false, strategy: "reversal" }),
      ["passed", "strategy"],
    ],
  ];
  it.each(cases)(
    "is refused when the evidence %s",
    async (_, evidence, checks) => {
      const { journal, up } = setup();
      const change = await up(evidence);
      expect(change.changed).toBe(false);
      expect(change.problems.map((item) => item.check)).toEqual(checks);
      expect(await stageOf(journal)).toBe("research");
      const [refused] = await deskEvents(journal, "promotion-refused");
      expect(refused?.problems).toEqual(change.problems);
    },
  );

  it("does not care in what order the parameters were written", async () => {
    const { up } = setup();
    const params = Object.fromEntries(
      Object.entries(config.strategy.params).reverse(),
    );
    expect(await up(other({ params }))).toMatchObject({ changed: true });
  });

  it("to paper needs the time, the bars, and a small divergence", async () => {
    const early = setup();
    await early.up();
    await shadowed(early, 10, 0.001);
    const first = await early.up();
    expect(first.problems.map((item) => item.check)).toEqual([
      "shadow-time",
      "shadow-bars",
    ]);
    const off = setup();
    await off.up();
    await shadowed(off, 30, 0.003);
    const second = await off.up();
    expect(second.problems).toMatchObject([
      { check: "divergence", observed: expect.stringMatching(/^0\.00(3|29)/) },
    ]);
    // Asleep for a week is time and no bars.
    const idle = setup();
    await idle.up();
    await idle.clock.advance(200 * HOUR_MS);
    const third = await idle.up();
    expect(third.problems.map((item) => item.check)).toEqual([
      "shadow-bars",
      "divergence",
    ]);
  });

  it.each([
    "",
    "desk",
    "Desk ",
    "ＤＥＳＫ",
    "d.e.s.k",
    "test",
    "TS Momentum",
    "agent",
  ])("is not signed by %j", async (by) => {
    const { journal, up } = setup();
    await expect(up(undefined, { by })).rejects.toThrow(/person/);
    expect(journal.version("desk:test")).toBe(0);
  });

  it("needs a reason", async () => {
    const { up } = setup();
    await expect(up(undefined, { reason: "  " })).rejects.toThrow(/reason/);
  });

  it("starts from research again when the strategy is another one", async () => {
    const world = setup();
    await world.up();
    await shadowed(world, 30, 0);
    const changed = deskConfig({
      dataset: BUNDLE_DATASET,
      strategy: {
        name: "ts-momentum",
        params: { ...config.strategy.params, lookback: 48 },
      },
    });
    const change = await world.up(bundleFor(changed, START), {
      config: changed,
    });
    expect(change).toMatchObject({ from: "research", to: "shadow" });
  });

  it("does not build on what happened in a replay", async () => {
    const { clock, journal, up } = setup();
    await journal.append([
      encodeDeskEvent("desk:test", {
        type: "opened",
        t: clock.now(),
        mode: "replay",
        venue: "sim",
        by: "ann",
        config: "",
        subject: "",
      }),
    ]);
    const change = await up();
    expect(change.problems.map((item) => item.check)).toEqual(["replay"]);
  });

  it("gives way when the stream moved while it was looking", async () => {
    const world = setup();
    const { clock, journal } = world;
    // Another process demotes between the reading and the writing.
    const sly: Journal = {
      ...bound(journal),
      append: async (records, options) => {
        await journal.append([
          encodeDeskEvent("desk:test", {
            type: "feed",
            t: clock.now(),
            event: "x",
            detail: "y",
          }),
        ]);
        return journal.append(records, options);
      },
    };
    await expect(
      promote({
        journal: sly,
        clock,
        config,
        evidence: bundleFor(config, START),
        by: "ann",
        reason: "now",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await stageOf(journal)).toBe("research");
  });
});

function bound(journal: Journal): Journal {
  return {
    append: (records, options) => journal.append(records, options),
    read: (options) => journal.read(options),
    version: (stream) => journal.version(stream),
    streams: (prefix) => journal.streams(prefix),
    head: () => journal.head(),
    subscribe: (listener) => journal.subscribe(listener),
    verify: () => journal.verify(),
    close: () => journal.close(),
  };
}

describe("demotion by a person", () => {
  it("needs a name and a reason, and only goes down", async () => {
    const { clock, journal, up } = setup();
    await up();
    const down = (to: Stage, by = "ann", reason = "I do not like it") =>
      demote({ journal, clock, config, to, by, reason });
    await expect(down("shadow")).rejects.toThrow(/not below/);
    await expect(down("paper")).rejects.toThrow(/not below/);
    await expect(down("research", "desk")).rejects.toThrow(/person/);
    await expect(down("research", "ann", "")).rejects.toThrow(/reason/);
    await down("research");
    expect(await stageOf(journal)).toBe("research");
    // The evidence went with the stage.
    const state = await readDeskState(journal, "desk:test", config);
    expect(state.expectation).toBeUndefined();
  });
});

describe("the desk file", () => {
  // As it is in a file, where a time has a unit.
  const written = {
    ...config,
    execution: { ...config.execution, maxTargetAgeMs: "30m", retryMs: "10s" },
    promotion: {
      ...config.promotion,
      maxEvidenceAgeMs: "90d",
      minShadowMs: "1d",
    },
  };

  it("is refused with everything that is wrong with it", () => {
    const broken = {
      ...written,
      name: "Not A Name",
      extra: 1,
      demotion: {
        ...config.demotion,
        result: { clip: 0.01, tolerance: 0.02 },
      },
    };
    let message = "";
    try {
      checkDeskConfig(broken);
    } catch (error) {
      message = String(error);
    }
    expect(message).toMatch(/name/);
    expect(message).toMatch(/extra/);
    expect(message).toMatch(/tolerance below its clip/);
  });

  it("knows where the training of its strategy ends", () => {
    const strategy = {
      name: "ml-ranker",
      params: { horizon: 12, model: 0 },
      firstBar: 100,
      training: {
        mode: "anchored",
        trainBars: 90,
        testBars: 10,
        purgeBars: 12,
      },
    };
    expect(() => checkDeskConfig({ ...written, strategy })).toThrow(/firstBar/);
    const right = { ...strategy, firstBar: 102 };
    expect(digest(checkDeskConfig({ ...written, strategy: right }))).toMatch(
      /^[0-9a-f]{64}$/,
    );
  });
});
