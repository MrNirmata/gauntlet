import { describe, expect, it } from "vitest";
import {
  calibrate,
  momentumScenario,
  noiseScenario,
  type SeedOutcome,
  summarizeSeeds,
} from "../../src/research/calibration.ts";
import { catchMistake, mistakes } from "../../src/research/mistakes.ts";

// Small markets, so that hundreds fit into a test. The larger run is in
// studies/calibration.
const SMALL = { bars: 800, symbols: 3 };
// A mistake has to stand out from the noise, which takes some more bars.
const MIDDLE = { bars: 2000, symbols: 6 };

describe("the pipeline on markets of known truth", () => {
  it("lets no more than one in a hundred studies of noise through", async () => {
    const found = await calibrate(noiseScenario(0.3, SMALL), { seeds: 200 });
    // One pass in 200 has a chance of 87% at a true rate of 1%, and seven
    // have one of 0.5%.
    expect(found.passed).toBeLessThan(7);
    // The same studies would have sold something to most people.
    expect(found.tempting / found.studies).toBeGreaterThan(0.2);
  }, 120_000);

  it("finds an effect that is large enough", async () => {
    const found = await calibrate(momentumScenario(3), { seeds: 8 });
    expect(found.passed).toBeGreaterThanOrEqual(6);
  }, 60_000);

  it("does not find one that is lost in the noise", async () => {
    const found = await calibrate(momentumScenario(0.5), { seeds: 6 });
    expect(found.passed).toBeLessThanOrEqual(1);
  }, 60_000);
});

describe("planted mistakes", () => {
  it.each(mistakes(MIDDLE).map((item) => [item.name, item] as const))(
    "%s is caught by the gate that is there for it",
    async (_, mistake) => {
      const found = await catchMistake(mistake, { seeds: 5 });
      expect(found.rejected).toBe(5);
      expect(found.caught, `median Sharpe ${found.medianSharpe}`).toBe(5);
    },
    60_000,
  );
});

describe("the summary of a calibration", () => {
  const outcome = (seed: number, failed: readonly string[][]): SeedOutcome => ({
    seed,
    candidates: failed.map((gates, i) => ({
      strategy: `s${i}`,
      passed: gates.length === 0,
      sharpe: i,
      tempting: i === 1,
      failed: gates,
    })),
  });

  it("counts studies and not strategies, and gates that stood alone", () => {
    const found = summarizeSeeds({ name: "x", edge: false }, [
      outcome(1, [[], []]),
      outcome(2, [["tail"], ["tail", "costs"]]),
      outcome(3, [["costs"], ["costs"]]),
    ]);
    expect(found).toMatchObject({
      studies: 3,
      passed: 1,
      candidates: 6,
      candidatesPassed: 2,
      tempting: 3,
      medianSharpe: 1,
    });
    const gate = (name: string) =>
      found.gates.find((item) => item.gate === name);
    expect(gate("tail")).toMatchObject({ failed: 2, alone: 1 });
    expect(gate("costs")).toMatchObject({ failed: 3, alone: 2 });
    // Clopper and Pearson for 1 of 3.
    expect(found.low).toBeCloseTo(0.0084, 3);
    expect(found.high).toBeCloseTo(0.9057, 3);
  });
});
