import { describe, expect, it } from "vitest";
import { Prng } from "../../src/base/index.ts";
import {
  BernsteinSequence,
  type BetaShape,
  BettingSequence,
  type ConfidenceSequence,
  type Count,
  posterior,
  probabilityGreater,
  Sprt,
  type SprtPlan,
  shrinkRates,
  wilson,
} from "../../src/stats/index.ts";
import { allNear, frequency, load, near } from "./support.ts";

const known = load<{
  greater: [number, number, number, number, number][];
  shrinkage: { tasks: [number, number][]; alpha: number; beta: number };
  sequences: {
    values: number[];
    level: number;
    grid: number;
    bernstein: [number, number][];
    betting: [number, number][];
  }[];
}>("sequential");

describe("the sequential probability ratio test", () => {
  // The exact chance of accepting the alternative and the mean length, by
  // following the distribution of the number of passes while undecided.
  const operate = (plan: SprtPlan, rate: number, horizon: number) => {
    let open = new Map([[0, 1]]);
    let accepted = 0;
    let trials = 0;
    const pass = Math.log(plan.alternativeRate / plan.nullRate);
    const fail = Math.log((1 - plan.alternativeRate) / (1 - plan.nullRate));
    const upper = Math.log((1 - plan.beta) / plan.alpha);
    const lower = Math.log(plan.beta / (1 - plan.alpha));
    for (let n = 1; n <= horizon; n += 1) {
      const next = new Map<number, number>();
      for (const [passes, mass] of open) {
        trials += mass;
        for (const [more, share] of [
          [1, rate],
          [0, 1 - rate],
        ] as const) {
          const k = passes + more;
          const ratio = k * pass + (n - k) * fail;
          if (ratio >= upper) accepted += mass * share;
          else if (ratio > lower)
            next.set(k, (next.get(k) ?? 0) + mass * share);
        }
      }
      open = next;
    }
    return { accepted, trials };
  };
  const plan = {
    nullRate: 0.8,
    alternativeRate: 0.9,
    alpha: 0.05,
    beta: 0.1,
  };

  it("keeps both error rates, computed exactly and met by simulation", () => {
    const underNull = operate(plan, 0.8, 3000);
    const underAlternative = operate(plan, 0.9, 3000);
    expect(underNull.accepted).toBeLessThanOrEqual(0.05 / 0.9);
    expect(1 - underAlternative.accepted).toBeLessThanOrEqual(0.1 / 0.95);
    const prng = new Prng(61);
    let trials = 0;
    const { share, slack } = frequency(4000, () => {
      const test = new Sprt(plan);
      while (test.push(prng.chance(0.8)) === "continue");
      trials += test.trials;
      return test.decision === "accept-alternative";
    });
    const expected = underNull.accepted;
    expect(Math.abs(share - expected)).toBeLessThan(slack(expected));
    near(trials / 4000, underNull.trials, 0.05, "mean length");
  });

  it("a decision stands, whatever comes after it", () => {
    const test = new Sprt(plan);
    while (test.push(true) === "continue");
    const { trials } = test;
    for (let k = 0; k < 50; k += 1) test.push(false);
    expect(test.decision).toBe("accept-alternative");
    expect(test.trials).toBe(trials);
  });

  it("hypotheses that cannot be told apart are refused", () => {
    expect(() => new Sprt({ ...plan, alternativeRate: 0.8 })).toThrow("same");
    expect(() => new Sprt({ ...plan, alternativeRate: 1 })).toThrow("between");
  });
});

describe("confidence sequences", () => {
  it("both agree at every step with direct versions of the formulas", () => {
    for (const { values, level, grid, bernstein, betting } of known.sequences) {
      const first = new BernsteinSequence({ level });
      const second = new BettingSequence({ level, grid });
      values.forEach((value, index) => {
        first.push(value);
        second.push(value);
        const a = first.current;
        const b = second.current;
        const label = `step ${index}`;
        allNear([a.low, a.high], bernstein[index] ?? [], 1e-10, label);
        allNear([b.low, b.high], betting[index] ?? [], 1e-12, label);
      });
    }
  });

  // Coverage simulation: no library has these. The event is that the interval
  // misses the true mean at any of 1000 looks.
  const everMisses = (
    make: () => ConfidenceSequence,
    draw: (prng: Prng) => number,
    truth: number,
    seed: number,
  ) => {
    const prng = new Prng(seed);
    return frequency(500, () => {
      const sequence = make();
      for (let look = 0; look < 1000; look += 1) {
        sequence.push(draw(prng));
      }
      // The intervals only shrink, so the last one missing is any missing.
      const { low, high, contradicted } = sequence.current;
      return contradicted || truth < low || truth > high;
    });
  };

  it("miss the truth at any of 1000 looks no more often than they say", () => {
    const cases: [string, (prng: Prng) => number, number][] = [
      ["rate 0.05", (prng) => (prng.chance(0.05) ? 1 : 0), 0.05],
      ["rate 0.5", (prng) => (prng.chance(0.5) ? 1 : 0), 0.5],
      ["rate 0.93", (prng) => (prng.chance(0.93) ? 1 : 0), 0.93],
      ["squared uniform", (prng) => prng.next() ** 2, 1 / 3],
    ];
    cases.forEach(([name, draw, truth], index) => {
      for (const [kind, make] of [
        ["betting", () => new BettingSequence({ level: 0.9, grid: 200 })],
        ["Bernstein", () => new BernsteinSequence({ level: 0.9 })],
      ] as const) {
        const { share, slack } = everMisses(make, draw, truth, 62 + index);
        expect(share, `${kind}, ${name}`).toBeLessThan(0.1 + slack(0.1));
      }
    });
  });

  it("a Wilson interval looked at after each trial misses far more often", () => {
    const prng = new Prng(66);
    const { share } = frequency(500, () => {
      let successes = 0;
      for (let trials = 1; trials <= 1000; trials += 1) {
        if (prng.chance(0.5)) successes += 1;
        const { low, high } = wilson({ successes, trials }, 0.9);
        if (trials >= 10 && (low > 0.5 || high < 0.5)) return true;
      }
      return false;
    });
    expect(share).toBeGreaterThan(0.4);
  });

  it("betting is the shorter one early, and both close in on the mean", () => {
    const prng = new Prng(67);
    const widths = (looks: number): [number, number] => {
      let betting = 0;
      let bernstein = 0;
      for (let run = 0; run < 40; run += 1) {
        const pair = [new BettingSequence(), new BernsteinSequence()] as const;
        for (let k = 0; k < looks; k += 1) {
          const value = prng.chance(0.9) ? 1 : 0;
          for (const sequence of pair) sequence.push(value);
        }
        betting += (pair[0].current.high - pair[0].current.low) / 40;
        bernstein += (pair[1].current.high - pair[1].current.low) / 40;
      }
      return [betting, bernstein];
    };
    const [betting, bernstein] = widths(50);
    expect(betting).toBeLessThan(0.9 * bernstein);
    const late = widths(1000);
    expect(Math.max(...late)).toBeLessThan(0.08);
  });

  it("takes paired differences from -1 to 1 and settles which is better", () => {
    const prng = new Prng(68);
    const sequence = new BettingSequence({ bounds: { low: -1, high: 1 } });
    let looks = 0;
    while (sequence.current.low <= 0 && looks < 5000) {
      const baseline = prng.chance(0.6) ? 1 : 0;
      sequence.push((prng.chance(0.8) ? 1 : 0) - baseline);
      looks += 1;
    }
    expect(looks).toBeLessThan(1000);
    expect(sequence.current.high).toBeGreaterThan(0.2);
  });

  it("says so when the values do not share one mean", () => {
    for (const sequence of [new BettingSequence(), new BernsteinSequence()]) {
      for (let k = 0; k < 400; k += 1) sequence.push(1);
      expect(sequence.current.contradicted).toBe(false);
      for (let k = 0; k < 4000; k += 1) sequence.push(0);
      const { contradicted, low, high } = sequence.current;
      expect(contradicted).toBe(true);
      expect(low).toBeLessThanOrEqual(high);
    }
  });

  it("starts at the bounds and refuses a value outside them", () => {
    const sequence = new BettingSequence({ bounds: { low: -1, high: 1 } });
    expect(sequence.current).toMatchObject({ low: -1, high: 1, n: 0 });
    expect(() => sequence.push(1.5)).toThrow("outside -1 to 1");
    expect(() => sequence.push(Number.NaN)).toThrow("not a finite");
    expect(sequence.current.n).toBe(0);
  });
});

describe("Bayesian comparison", () => {
  it("P(candidate > baseline) agrees with the exact sum", () => {
    for (const [a, b, c, d, p] of known.greater) {
      const under: BetaShape = { alpha: a, beta: b };
      const over: BetaShape = { alpha: c, beta: d };
      const label = `Beta(${c}, ${d}) over Beta(${a}, ${b})`;
      near(probabilityGreater(under, over).greater, p, 1e-10, label);
      near(probabilityGreater(over, under).less, p, 1e-10, label);
    }
  });

  it("a tiny probability is itself and not a rounded 0", () => {
    const { greater, less } = probabilityGreater(
      { alpha: 90, beta: 10 },
      { alpha: 10, beta: 90 },
    );
    expect(greater).toBeGreaterThan(0);
    expect(greater).toBeLessThan(1e-25);
    expect(less).toBeCloseTo(1, 14);
  });

  const count = ([successes, trials]: [number, number]): Count => ({
    successes,
    trials,
  });

  it("the fitted prior is the one scipy's optimizer finds", () => {
    const { tasks, alpha, beta } = known.shrinkage;
    const { pooled, prior } = shrinkRates(tasks.map(count));
    expect(pooled).toBe(false);
    near(prior.alpha, alpha, 1e-4, "alpha");
    near(prior.beta, beta, 1e-4, "beta");
  });

  it("shrunken rates are closer to the truth than the raw ones", () => {
    const prng = new Prng(69);
    let raw = 0;
    let shrunken = 0;
    for (let round = 0; round < 60; round += 1) {
      const rates = Array.from({ length: 30 }, () => prng.between(0.4, 0.9));
      const tasks = rates.map((rate) => {
        let successes = 0;
        for (let k = 0; k < 5; k += 1) if (prng.chance(rate)) successes += 1;
        return { successes, trials: 5 };
      });
      shrinkRates(tasks).tasks.forEach((task, index) => {
        const truth = rates[index] as number;
        shrunken += (task.value - truth) ** 2;
        raw += ((tasks[index] as Count).successes / 5 - truth) ** 2;
      });
    }
    expect(shrunken).toBeLessThan(0.6 * raw);
  });

  it("tasks that all passed are pooled and not called certain", () => {
    const tasks = Array.from({ length: 4 }, () => ({
      successes: 5,
      trials: 5,
    }));
    const { pooled, tasks: rates } = shrinkRates(tasks);
    expect(pooled).toBe(true);
    const all = posterior({ successes: 20, trials: 20 });
    expect(rates[0]?.value).toBeCloseTo(all.alpha / (all.alpha + all.beta), 12);
    expect(rates[0]?.low).toBeLessThan(0.9);
    // Rates more even than chance would make them leave no spread either.
    const even = Array.from({ length: 9 }, () => ({
      successes: 5,
      trials: 10,
    }));
    expect(shrinkRates(even).pooled).toBe(true);
    const huge = { successes: 1, trials: 1e12 };
    expect(() => shrinkRates([huge, huge])).toThrow("over 1000000");
  });
});
