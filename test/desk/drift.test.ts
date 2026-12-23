import { expect, it } from "vitest";
import { fixed } from "../../src/base/fixed.ts";
import { Prng } from "../../src/base/prng.ts";
import { Drift, measure } from "../../src/desk/drift.ts";
import type { DeskEvent } from "../../src/desk/events.ts";
import type { Holding, Quote } from "../../src/desk/types.ts";
import { COSTS } from "./support.ts";

const LIMITS = {
  level: 0.95,
  execution: { clip: 0.01, tolerance: 0.0005 },
  result: { clip: 0.05, tolerance: 0.003 },
};

function normal(prng: Prng): number {
  const radius = Math.sqrt(-2 * Math.log(1 - prng.next()));
  return radius * Math.cos(2 * Math.PI * prng.next());
}

// Bars until the alarm, or undefined.
function alarmAfter(
  seed: number,
  bars: number,
  bar: (prng: Prng) => { realized: number; expected: number },
): { readonly bars: number; readonly cause: string } | undefined {
  const drift = new Drift(LIMITS, 0.0001);
  const prng = new Prng(seed);
  for (let at = 1; at <= bars; at += 1) {
    drift.push({ ...bar(prng), counted: true });
    const verdict = drift.verdict();
    if (verdict) return { bars: at, cause: verdict.cause };
  }
  return undefined;
}

// The mean is exactly as far down as is tolerated, which is the worst case,
// and there is a look after each bar.
it("raises a false alarm in fewer runs than its level allows", () => {
  const runs = 400;
  let alarms = 0;
  for (let seed = 1; seed <= runs; seed += 1) {
    const found = alarmAfter(seed, 2000, (prng) => {
      const market = normal(prng) * 0.004;
      const expected = 0.0001 - 0.0025 + market;
      return { expected, realized: expected - 0.0005 + normal(prng) * 0.001 };
    });
    if (found) alarms += 1;
  }
  // 5% of 400 runs is 20.
  expect(alarms).toBeLessThanOrEqual(20);
});

it("finds an execution that costs more than was expected", () => {
  for (let seed = 1; seed <= 50; seed += 1) {
    const found = alarmAfter(seed, 2000, (prng) => {
      const expected = normal(prng) * 0.01;
      return { expected, realized: expected - 0.002 + normal(prng) * 0.001 };
    });
    expect(found?.cause, `seed ${seed}`).toBe("execution");
    expect(found?.bars, `seed ${seed}`).toBeLessThan(400);
  }
});

it("finds a strategy that loses although it is executed as expected", () => {
  for (let seed = 1; seed <= 50; seed += 1) {
    const found = alarmAfter(seed, 5000, (prng) => {
      const realized = -0.008 + normal(prng) * 0.01;
      return { realized, expected: realized };
    });
    expect(found?.cause, `seed ${seed}`).toBe("result");
  }
});

it("does not see errors that cancel out", () => {
  const found = alarmAfter(1, 3000, (prng) => {
    const error = prng.next() < 0.5 ? 0.004 : -0.004;
    return { expected: 0, realized: error };
  });
  expect(found).toBeUndefined();
});

it("does not count a bar that covers more than one", () => {
  const drift = new Drift(LIMITS, 0);
  drift.push({ realized: -1, expected: 0, counted: false });
  expect(drift.bars).toBe(0);
  expect(drift.divergence).toBeUndefined();
  expect(drift.verdict()).toBeUndefined();
});

it("expects what the cost model says of the trade that was meant", () => {
  const quote = (mark: number): Quote => ({ t: 0, mark: fixed(mark) });
  const hold = (size: number, mark: number): Holding => ({
    symbol: "AAA",
    size: fixed(size),
    mark: fixed(mark),
  });
  const bar: Extract<DeskEvent, { readonly type: "bar" }> = {
    type: "bar",
    t: 0,
    bar: 0,
    index: 0,
    action: "paper",
    missed: 0,
    closes: {},
    funding: {},
    targets: { AAA: 0.3 },
    quotes: { AAA: quote(100) },
    book: { t: 0, cash: fixed(9000), holdings: [hold(10, 100)] },
    goals: { AAA: fixed(30) },
    left: {},
  };
  const outcome = measure({
    bar,
    // Bought 20 more at 100 and paid 5. The price went to 110.
    after: { t: 1, cash: fixed(6995), holdings: [hold(30, 110)] },
    marks: new Map([["AAA", 110]]),
    costs: COSTS,
    transfers: 0,
    paid: () => 0.001,
    volume: () => 800_000,
  });
  expect(outcome.realized).toBeCloseTo((6995 + 3300 - 10_000) / 10_000, 12);
  // 2,000 traded, which is 1/400 of the volume: 0.00045 + 0.0002 +
  // 0.01 / 20 = 0.00115. Funding is 30 * 100 * 0.001.
  const cost = 2000 * 0.00115 + 3;
  expect(outcome.expectedCost).toBeCloseTo(cost / 10_000, 12);
  expect(outcome.expected).toBeCloseTo((300 - cost) / 10_000, 12);
});
