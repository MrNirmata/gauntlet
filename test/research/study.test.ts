import { beforeAll, describe, expect, it } from "vitest";
import { digest } from "../../src/base/json.ts";
import {
  calibrationSpec,
  momentumScenario,
  type Size,
  syntheticMarket,
} from "../../src/research/calibration.ts";
import { gridOf } from "../../src/research/data.ts";
import type { StrategySource } from "../../src/research/decide.ts";
import {
  neededSharpe,
  reportMarkdown,
  trialsCsv,
} from "../../src/research/report.ts";
import { parseSpec, specDigest } from "../../src/research/spec.ts";
import {
  runStudy,
  type StudyOptions,
  type StudyResult,
} from "../../src/research/study.ts";
import { trialLedger } from "../../src/research/trials.ts";
import type { EvidenceBundle } from "../../src/research/types.ts";
import { chooseUniverse, isPicked } from "../../src/research/universe.ts";
import {
  readBundle,
  verifyBundle,
  verifyBundles,
} from "../../src/research/verify.ts";
import { candles, codeOf, journal, market, noise } from "./helpers.ts";

const strong = momentumScenario(3);
const small: Size = { bars: 1200, symbols: 4 };
const fresh = () => trialLedger(journal());
const smallStudy = (seed: number): Omit<StudyOptions, "ledger"> => ({
  spec: calibrationSpec(seed, small),
  data: syntheticMarket(
    { kind: "gbm", drift: 0, volatility: 0.8 },
    seed,
    small,
  ),
});

describe("a study of a market with a strong effect", () => {
  const options = { spec: strong.spec(1), data: strong.data(1) };
  let study: StudyResult;
  let good: EvidenceBundle;
  const ledger = fresh();

  beforeAll(async () => {
    study = await runStudy({ ...options, ledger });
    good = study.bundles.find((bundle) => bundle.passed) as EvidenceBundle;
  });

  it("gives evidence for the strategy that follows it, and opens the holdout once", async () => {
    expect(good.strategy).toBe("ts-momentum");
    expect(good.metrics.holdoutOpening).toBe(1);
    expect(await ledger.looks()).toHaveLength(1);
    expect(good.trials).toBe(24);
    const reversal = study.bundles.find((item) => item.strategy === "reversal");
    expect(reversal?.passed).toBe(false);
    expect(reversal?.metrics.holdoutOpening).toBe(0);
    expect(reversal?.metrics).not.toHaveProperty("holdoutSharpe");
  });

  it("verifies from the data alone", async () => {
    expect(await verifyBundle(good, options)).toEqual({
      ok: true,
      problems: [],
    });
  });

  it("does not verify a bundle that was made to look better", async () => {
    const seal = (changes: Partial<EvidenceBundle>): EvidenceBundle => {
      const { digest: _, ...body } = { ...good, ...changes };
      return { ...body, digest: digest(body) };
    };
    const bad = study.bundles.find(
      (item) => item.strategy === "reversal",
    ) as EvidenceBundle;
    const { digest: _, ...rest } = bad;
    const flipped = {
      ...rest,
      passed: true,
      gates: bad.gates.map((verdict) => ({ ...verdict, passed: true })),
    };
    const forged = [
      { ...good, seed: good.seed + 1 },
      seal({ metrics: { ...good.metrics, sharpe: 9 } }),
      seal({ params: { ...good.params, lookback: 21 } }),
      seal({ costs: { ...good.costs, takerFee: 0 } }),
      { ...flipped, digest: digest(flipped) },
    ];
    const checks = await verifyBundles(forged, options);
    expect(checks.map((check) => check.ok)).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(checks[1]?.problems).toEqual([
      expect.stringContaining("metrics.sharpe: the bundle says 9"),
    ]);
  });

  it("does not verify against other data or an edited study", async () => {
    const other = await verifyBundle(good, {
      ...options,
      data: strong.data(2),
    });
    expect(other.ok).toBe(false);
    const cheaper = strong.spec(1);
    const edited = await verifyBundle(good, {
      ...options,
      spec: { ...cheaper, costs: { ...cheaper.costs, takerFee: 0.0005 } },
    });
    expect(edited.ok).toBe(false);
  });

  it("flags a second study that opens the same holdout", async () => {
    const spec = strong.spec(1);
    const second = await runStudy({
      spec: { ...spec, costs: { ...spec.costs, halfSpread: 0.00021 } },
      data: options.data,
      ledger,
    });
    const again = second.bundles.find(
      (item) => item.strategy === good.strategy,
    );
    expect(again?.metrics.holdoutOpening).toBe(2);
    expect(again?.passed).toBe(false);
    const holdout = again?.gates.find((item) => item.gate === "holdout");
    expect(holdout?.why).toContain("opening number 2");
    // Running the first one again is no new look.
    const first = await runStudy({ ...options, ledger });
    expect(first.bundles.map((item) => item.digest)).toEqual(
      study.bundles.map((item) => item.digest),
    );
  });
});

describe("a study of a market without an effect", () => {
  it("gives the same bundles to the byte, and leaves the holdout closed", async () => {
    const ledger = fresh();
    const first = await runStudy({ ...smallStudy(1), ledger });
    const second = await runStudy({ ...smallStudy(1), ledger: fresh() });
    expect(JSON.stringify(second.bundles)).toBe(JSON.stringify(first.bundles));
    expect(first.bundles.some((bundle) => bundle.passed)).toBe(false);
    expect(await ledger.looks()).toEqual([]);
    for (const bundle of first.bundles) {
      expect(readBundle(JSON.parse(JSON.stringify(bundle)))).toEqual(bundle);
      expect(bundle.gates).toHaveLength(16);
    }
  });

  it("shows no strategy a candle of the holdout while it is locked", async () => {
    let latest = 0;
    let longest = 0;
    const spy: StrategySource = {
      name: "spy",
      describe: "",
      grid: [{ a: 1 }, { a: 2 }],
      create: (params, data) => {
        longest = Math.max(longest, gridOf(data).length);
        return {
          name: "spy",
          params,
          warmup: 1,
          decide: (view) => {
            latest = Math.max(latest, view.now);
            return new Map([["BTC", 0.1 * (params.a as number)]]);
          },
        };
      },
    };
    const { data } = smallStudy(2);
    const { window } = await runStudy({
      spec: calibrationSpec(2, small, { strategies: [{ name: "spy" }] }),
      data,
      sources: [spy],
      ledger: fresh(),
    });
    expect(latest).toBe(window.holdoutAt);
    expect(longest).toBe(window.holdout);
  });

  it("counts the trials of earlier studies against a later one", async () => {
    const ledger = fresh();
    const alone = await runStudy({ ...smallStudy(3), ledger: fresh() });
    for (let turn = 1; turn <= 5; turn += 1) {
      const { spec, data } = smallStudy(3);
      await runStudy({ spec: { ...spec, seed: 1000 + turn }, data, ledger });
    }
    const late = await runStudy({ ...smallStudy(3), ledger });
    expect(alone.bundles[0]?.trials).toBe(24);
    expect(late.bundles[0]?.trials).toBe(144);
    const seen = (study: StudyResult): number =>
      study.bundles[0]?.gates.find((item) => item.gate === "deflated-sharpe")
        ?.observed as number;
    expect(seen(late)).toBeLessThan(seen(alone));
  });

  it("stops when it is told to", async () => {
    const stop = new AbortController();
    stop.abort();
    await expect(
      runStudy({ ...smallStudy(1), ledger: fresh(), signal: stop.signal }),
    ).rejects.toMatchObject({ code: "cancelled" });
  });
});

describe("the universe", () => {
  const thin = candles("THIN", {
    close: Array(50).fill(1),
    volume: Array(50).fill(5),
  });
  const wide = candles("WIDE", {
    close: Array(50).fill(1),
    volume: Array(50).fill(9),
  });
  const late = candles("LATE", {
    close: Array(50).fill(1),
    volume: Array.from({ length: 50 }, (_, bar) => (bar < 20 ? 1 : 1e6)),
  });
  const data = market([thin, wide, late]);

  it("by volume goes by the first bars and not by what came to trade later", () => {
    const chosen = chooseUniverse(data, { topByVolume: 2, bars: 20 }, 20);
    expect([...chosen.candles.keys()]).toEqual(["WIDE", "THIN"]);
    expect(
      codeOf(() => chooseUniverse(data, { topByVolume: 2, bars: 21 }, 20)),
    ).toBe("invalid-config");
  });

  it("is picked by hand when a symbol is left out, however often others are named", () => {
    const picked = (...symbols: string[]) => isPicked({ symbols }, data);
    expect(picked("THIN", "WIDE")).toBe(true);
    expect(picked("THIN", "WIDE", "WIDE")).toBe(true);
    expect(picked("THIN", "WIDE", "LATE")).toBe(false);
  });

  it("refuses a symbol that is not there", () => {
    expect(codeOf(() => chooseUniverse(data, { symbols: ["X"] }, 1))).toBe(
      "not-found",
    );
  });
});

describe("a study file", () => {
  const file = {
    name: "a-study",
    dataset: "data",
    ledger: "ledger",
    strategies: [{ name: "reversal" }],
    splits: {
      mode: "anchored",
      trainBars: 100,
      testBars: 10,
      purgeBars: 0,
      holdoutShare: 0.2,
    },
    costs: {
      takerFee: 0.0005,
      makerFee: 0,
      halfSpread: 0.0001,
      impact: 0.01,
      funding: true,
    },
    seed: 1,
  };
  const read = (changes: object) =>
    parseSpec(JSON.stringify({ ...file, ...changes }));

  it("has one digest for one question, whatever it is called", () => {
    const plain = specDigest(read({}));
    expect(
      specDigest(
        read({ name: "other", ledger: "x", notes: ["n"], universe: "all" }),
      ),
    ).toBe(plain);
    expect(specDigest(read({ seed: 2 }))).not.toBe(plain);
  });

  it("is refused when it is wrong", () => {
    for (const changes of [
      { name: "../up" },
      { splitz: {} },
      { strategies: [] },
      { strategies: [{ name: "a" }, { name: "a" }] },
      { splits: { ...file.splits, holdoutShare: 0 } },
      { execution: { delayBars: 0 } },
      { execution: { maxGross: 0 } },
      { costs: { ...file.costs, takerFee: -1 } },
    ]) {
      expect(() => read(changes), JSON.stringify(changes)).toThrow();
    }
    expect(codeOf(() => parseSpec("{"))).toBe("invalid-config");
  });
});

describe("the report", () => {
  it("states the sample, every gate, the bar, and the notes", async () => {
    const { spec, data } = smallStudy(4);
    const study = await runStudy({
      spec: {
        ...spec,
        notes: ["Somebody looked."],
        forecasts: { horizon: 6, trainBars: 400, refitBars: 200 },
      },
      data,
      ledger: fresh(),
    });
    const text = reportMarkdown(study);
    expect(text).toContain("None of the 4 strategies passed");
    expect(text).toContain("it was not opened");
    expect(text).toContain("a fee of 4.5 basis points, a half spread of 2.0");
    expect(text).toContain("- Somebody looked.");
    expect(text.match(/^\| holdout \| FAIL/gm)).toHaveLength(4);
    expect(study.forecasts).toHaveLength(12);
    expect(trialsCsv(study).trim().split("\n")).toHaveLength(25);
  });

  it("names the ratio at which the deflated Sharpe gate gives way", () => {
    // One trial: 1.645 standard errors of 1 / sqrt(years).
    expect(neededSharpe(8760, 8760, 1, 0.95)).toBeCloseTo(1.645, 2);
    expect(neededSharpe(8760, 8760, 100, 0.95)).toBeGreaterThan(4);
  });

  it("a study without trades has zeros and no evidence", async () => {
    const data = noise(1, 800);
    const { bundles } = await runStudy({
      spec: calibrationSpec(
        1,
        { bars: 800, symbols: 3 },
        {
          strategies: [{ name: "nothing" }],
        },
      ),
      data,
      sources: [
        {
          name: "nothing",
          describe: "",
          grid: [{ a: 1 }, { a: 2 }],
          create: (params) => ({
            name: "nothing",
            params,
            warmup: 1,
            decide: () => new Map(),
          }),
        },
      ],
      ledger: fresh(),
    });
    expect(bundles[0]?.passed).toBe(false);
    expect(bundles[0]?.metrics.sharpe).toBe(0);
  });
});
