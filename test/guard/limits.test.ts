import { expect, test } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { Prng } from "../../src/base/prng.ts";
import { DAY, LimitBook } from "../../src/guard/limits.ts";
import type { Charges } from "../../src/guard/types.ts";
import type { Obligation } from "../../src/policy/types.ts";

type Made = { at: number; charges: Charges; caller: string; amount: number };

const PER = "principal";
const LIMIT = { count: 5, windowMs: 1000 };
const MAX = 1;

const obligations = (amount: number): Obligation[] => [
  { kind: "limit", rule: "r", limit: { ...LIMIT, per: PER } },
  { kind: "budget", rule: "r", name: "money", amount, max: MAX },
];

// The model keeps every call forever and counts them all each time. The
// amounts are tenths, so it counts them as whole numbers.
function allowed(
  made: readonly Made[],
  now: number,
  caller: string,
  amount: number,
) {
  const mine = made.filter((item) => item.caller === caller);
  const recent = mine.filter((item) => item.at > now - LIMIT.windowMs);
  const today = mine.filter(
    (item) => Math.floor(item.at / DAY) === Math.floor(now / DAY),
  );
  const spent = today.reduce(
    (sum, item) => sum + Math.round(item.amount * 10),
    0,
  );
  return (
    recent.length < LIMIT.count && spent + Math.round(amount * 10) <= MAX * 10
  );
}

test("agrees with counting every call again, over refunds and restarts", async () => {
  for (let seed = 0; seed < 150; seed += 1) {
    const prng = new Prng(seed);
    // Close to midnight, so that some runs cross it.
    const clock = new VirtualClock(DAY * 100 - prng.int(20_000));
    let book = new LimitBook(clock);
    let made: Made[] = [];
    for (let step = 0; step < 80; step += 1) {
      await clock.advance(prng.int(prng.chance(0.1) ? 20_000 : 400));
      const now = clock.now();
      if (prng.chance(0.05)) {
        // What the journal has is all that is left.
        book = new LimitBook(clock);
        for (const { charges, at } of made) book.restore(charges, at);
      }
      if (prng.chance(0.15) && made.length > 0) {
        const [back] = made.splice(prng.int(made.length), 1);
        if (back) book.refund(back.charges, back.at);
      }
      const caller = prng.chance(0.5) ? "ada" : "bob";
      const amount = prng.int(4) / 10;
      const expected = allowed(made, now, caller, amount);
      const got = book.charge(
        { session: `s${prng.int(9)}`, principal: caller, tool: "t" },
        obligations(amount),
      );
      expect("charges" in got, `seed ${seed}, step ${step}`).toBe(expected);
      if ("charges" in got) {
        made.push({ at: now, charges: got.charges, caller, amount });
      }
      made = made.filter((item) => item.at > now - 2 * DAY);
    }
  }
});

test("a call that one limit refuses takes nothing from the others", () => {
  const book = new LimitBook(new VirtualClock(0));
  const caller = { session: "s", principal: "p", tool: "t" };
  expect(book.charge(caller, obligations(2))).toHaveProperty("refused");
  for (let index = 0; index < LIMIT.count; index += 1) {
    expect(book.charge(caller, obligations(0))).toHaveProperty("charges");
  }
});

test("an amount that is no number of units is refused", () => {
  const book = new LimitBook(new VirtualClock(0));
  const caller = { session: "s", principal: "p", tool: "t" };
  for (const amount of [Number.NaN, Number.POSITIVE_INFINITY, 1e300]) {
    expect(book.charge(caller, obligations(amount))).toHaveProperty("refused");
  }
});
