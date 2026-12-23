import { describe, expect, it } from "vitest";
import { type Fixed, fixed } from "../../src/base/fixed.ts";
import { Prng } from "../../src/base/prng.ts";
import { replay } from "../../src/venue/replica.ts";
import {
  describeOperations,
  MARKETS,
  type Operation,
  randomOperations,
  run,
  shrink,
} from "./operations.ts";

const RUNS = 40;
const OPERATIONS = 1500;

describe("conservation", () => {
  it("keeps every unit and every position over random trading, and replays from the log", () => {
    const seen = new Map<string, number>();
    for (let seed = 1; seed <= RUNS; seed += 1) {
      const all = randomOperations(new Prng(seed), OPERATIONS);
      const operations =
        seed % 2 === 0 ? all : all.filter((item) => item.kind !== "halt");
      // Some runs start without an insurance fund, so that nothing stands
      // between a bankrupt account and the traders on the other side.
      const insuranceFund = seed % 3 === 0 ? fixed(0) : fixed(500);
      const result = run(operations, { insuranceFund });
      if (result.failure !== undefined) {
        const least = shrink(
          operations,
          (items) => run(items, { insuranceFund }).failure !== undefined,
        );
        throw new Error(
          `seed ${seed}: ${result.failure}\n${run(least, { insuranceFund }).failure}\n${describeOperations(least)}`,
        );
      }
      const live = result.exchange.snapshot();
      expect(result.replica.snapshot(), `seed ${seed}`).toEqual(live);
      expect(replay(MARKETS, result.lines).snapshot(), `seed ${seed}`).toEqual(
        live,
      );
      for (const [key, count] of result.seen) {
        seen.set(key, (seen.get(key) ?? 0) + count);
      }
    }
    // The property says nothing about a path that no run took.
    for (const key of [
      "trade:book",
      "trade:backstop",
      "trade:adl",
      "sweep:backstop",
      "sweep:bad-debt",
      "funding",
      "margin",
      "leverage",
      "halt",
      "schedule-cancel",
      "cancel:margin",
      "cancel:self-trade",
      "cancel:reduce-only",
      "cancel:scheduled",
      "cancel:liquidated",
      "reject:insufficient-margin",
      "reject:would-increase",
      "reject:would-take",
      "reject:halted",
    ]) {
      expect(seen.get(key) ?? 0, key).toBeGreaterThan(0);
    }
  });

  it("shrinks a run whose log is off by one unit to the two orders that show it", () => {
    const operations = randomOperations(new Prng(7), 400);
    // The log says that a buyer made one unit more than he did.
    const broken = (items: readonly Operation[]): boolean =>
      run(items, {
        tamper: (event) =>
          event.type === "trade" && event.kind === "book"
            ? {
                ...event,
                buyer: {
                  ...event.buyer,
                  realized: (event.buyer.realized + 1n) as Fixed,
                },
              }
            : event,
      }).failure !== undefined;
    expect(broken(operations)).toBe(true);
    const least = shrink(operations, broken);
    expect(least.map((operation) => operation.kind)).toEqual([
      "place",
      "place",
    ]);
  });
});
