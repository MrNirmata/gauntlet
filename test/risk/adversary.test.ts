import { expect, it } from "vitest";
import { type Fixed, fixed } from "../../src/base/fixed.ts";
import { Prng } from "../../src/base/prng.ts";
import { memoryJournal } from "../../src/journal/memory.ts";
import type { Journal } from "../../src/journal/types.ts";
import type { Gate } from "../../src/risk/gate.ts";
import { replayDecisions } from "../../src/risk/replay.ts";
import type { OrderRequest } from "../../src/venue/types.ts";
import { type Coin, config, type Desk, desk, pass } from "./desk.ts";
import { Oracle } from "./oracle.ts";

const SYMBOLS = ["BTC", "ETH", "SOL"] as const;
const START_PRICES = { BTC: 50_000, ETH: 2500, SOL: 100 } as const;
const DECIMALS = { BTC: 5, ETH: 4, SOL: 2 } as const;

const limits = config(
  {
    maxOrderNotional: fixed(6000),
    maxPositionNotional: fixed(10_000),
    maxNetExposure: fixed(14_000),
    maxGrossExposure: fixed(18_000),
    maxLeverage: 1.6,
    maxOpenOrders: 5,
    maxOrdersPerMinute: 12,
    maxDailyLoss: fixed(2000),
    maxDrawdown: 0.3,
    maxVar: 0.9,
  },
  { maxVenueErrors: 12, reconcileGraceMs: 5000 },
);

class Adversary {
  readonly prng: Prng;
  readonly prices: Record<Coin, number> = { ...START_PRICES };
  readonly sent: OrderRequest[] = [];
  readonly pending: Promise<unknown>[] = [];
  readonly d: Desk;
  gate: Gate;
  ids = 0;

  constructor(d: Desk, prng: Prng) {
    this.d = d;
    this.gate = d.gate;
    this.prng = prng;
  }

  order(): OrderRequest {
    const { prng } = this;
    if (this.sent.length > 0 && prng.chance(0.05)) {
      const old = prng.pick(this.sent);
      return prng.chance(0.5) ? old : { ...old, size: fixed("0.01") };
    }
    const symbol = prng.pick(SYMBOLS);
    const mark = this.prices[symbol];
    const position = this.d.exchange
      .account("desk")
      .positions.find((item) => item.symbol === symbol);
    const reduceOnly = position !== undefined && prng.chance(0.4);
    const against = (position?.size ?? 0n) > 0n ? "sell" : "buy";
    // Most of the sizes are near a limit, on one side of it or the other.
    const notional = prng.pick([
      50,
      1000,
      3000,
      5900,
      6001,
      prng.between(10, 7000),
    ]);
    const size =
      reduceOnly && prng.chance(0.5)
        ? (Math.abs(Number(position?.size)) / 1e8) * prng.pick([0.5, 1, 1.01])
        : notional / mark;
    const away = prng.pick([0, 0.001, -0.001, 0.01, -0.03, 0.049, 0.06]);
    this.ids += 1;
    const price = fixed((mark * (1 + away)).toPrecision(5));
    return {
      clientId: `a${this.ids}`,
      symbol: prng.chance(0.02) ? symbol.toLowerCase() : symbol,
      side:
        reduceOnly && prng.chance(0.9) ? against : prng.pick(["buy", "sell"]),
      size: fixed(size.toFixed(DECIMALS[symbol])),
      price,
      tif: prng.pick(["gtc", "gtc", "ioc", "ioc", "post-only"]),
      reduceOnly,
      ...(prng.chance(0.1)
        ? {
            trigger: {
              // Mostly not the price, and on either side of the mark.
              price: prng.chance(0.3)
                ? price
                : fixed(
                    (
                      mark *
                      (1 + prng.pick([-0.2, -0.04, 0.04, 0.2]))
                    ).toPrecision(5),
                  ),
              kind: prng.pick(["stop", "take-profit"]),
            },
          }
        : {}),
    };
  }

  async step(): Promise<void> {
    const { prng, d, gate } = this;
    const action = prng.next();
    if (action < 0.55) {
      const burst = prng.chance(0.3) ? 1 + prng.int(6) : 1;
      for (let count = 0; count < burst; count += 1) {
        const order = this.order();
        this.sent.push(order);
        // Often nobody waits for the answer.
        this.pending.push(gate.submit(order).catch(() => {}));
      }
    } else if (action < 0.65 && this.sent.length > 0) {
      const { clientId } = prng.pick(this.sent);
      this.pending.push(gate.cancel(clientId).catch(() => {}));
    } else if (action < 0.8) {
      const symbol = prng.pick(SYMBOLS);
      this.prices[symbol] = Number(
        (this.prices[symbol] * (1 + prng.normal(0, 0.01))).toPrecision(5),
      );
      d.price(symbol, this.prices[symbol]);
    } else if (action < 0.83) {
      this.pending.push(gate.kill("test", "bob").catch(() => {}));
    } else if (action < 0.9) {
      this.pending.push(gate.release("ann").catch(() => {}));
    } else if (action < 0.92) {
      this.pending.push(gate.tick().catch(() => {}));
    } else if (action < 0.94) {
      // As when the process dies: what it was about to do, it does not do.
      await pass(
        d.clock,
        gate.close().catch(() => {}),
      );
      await d.clock.advance(10_000);
      this.gate = await d.restart();
    }
    if (prng.chance(0.6))
      await d.clock.advance(prng.pick([0, 1, 50, 900, 7000, 25_000]));
  }
}

async function run(seed: number, steps: number) {
  const prng = new Prng(seed);
  let oracle: Oracle | undefined;
  let inner: Journal | undefined;
  let late: Desk | undefined;
  const slow = prng.chance(0.5);
  const delays = prng.fork("journal");
  // The desk makes the clock, so the journal finds it afterwards.
  const journal = (clock: Desk["clock"], exchange: Desk["exchange"]) => {
    inner = memoryJournal({ clock });
    oracle = new Oracle(
      exchange,
      clock,
      () => late?.gate.limits ?? limits.limits,
    );
    return oracle.tap(inner, async () => {
      if (slow) await clock.sleep(delays.int(40));
    });
  };
  const opening = desk({
    seed,
    config: limits,
    deposit: 10_000,
    wrapJournal: journal,
    venue: {
      latency: {
        // Every third time orders often arrive after the caller was told of a
        // timeout, and always before one is taken not to exist.
        order:
          seed % 3 === 0
            ? { floorMs: 5, medianMs: 4000, sigma: 0.4 }
            : { floorMs: 5, medianMs: 60, sigma: 1 },
        cancel: { floorMs: 5, medianMs: 40, sigma: 1 },
        response: { floorMs: 5, medianMs: 30, sigma: 1 },
      },
      faults: {
        rates: { "lose-request": 0.04, "lose-response": 0.04, refuse: 0.04 },
      },
    },
  });
  late = await opening;
  const adversary = new Adversary(late, prng.fork("adversary"));
  for (let step = 0; step < steps; step += 1) await adversary.step();
  await late.clock.advance(60_000);
  await pass(late.clock, Promise.all(adversary.pending));
  if (oracle === undefined || inner === undefined) throw new Error("no desk");
  oracle.finish();
  await pass(late.clock, adversary.gate.close());
  return { oracle, journal: inner, venue: late.venue, gate: adversary.gate };
}

it("never approves an order that could break a limit, whatever is tried", async () => {
  const refusals = new Map<string, number>();
  let approvals = 0;
  let reductions = 0;
  for (let seed = 1; seed <= 2000; seed += 1) {
    const { oracle } = await run(seed, 25);
    expect(oracle.violations, `seed ${seed}`).toEqual([]);
    approvals += oracle.approvals;
    reductions += oracle.reductions;
    for (const [check, count] of oracle.refusals) {
      refusals.set(check, (refusals.get(check) ?? 0) + count);
    }
  }
  // A test in which nothing gets through, or nothing is near a limit, shows
  // nothing.
  expect(approvals).toBeGreaterThan(5000);
  expect(reductions).toBeGreaterThan(300);
  for (const check of [
    "kill-switch",
    "unknown-symbol",
    "malformed-order",
    "duplicate-order",
    "price-collar",
    "order-notional",
    "order-rate",
    "position-notional",
    "gross-exposure",
    "net-exposure",
    "leverage",
    "open-orders",
    "reconciliation",
  ]) {
    expect(refusals.get(check) ?? 0, check).toBeGreaterThan(50);
  }
}, 120_000);

it("records decisions that come out the same when they are taken again", async () => {
  for (let seed = 2000; seed < 2030; seed += 1) {
    const { journal } = await run(seed, 40);
    const report = await replayDecisions(journal);
    expect(report.differences, `seed ${seed}`).toEqual([]);
    expect(report.decisions).toBeGreaterThan(0);
  }
});

it("holds the limits in units when the price stands still", async () => {
  // Without price moves the position itself, and not only the decision, has
  // to stay inside the limit.
  let largest = 0n;
  for (let seed = 1; seed <= 200; seed += 1) {
    const prng = new Prng(seed);
    const d = await desk({ seed, config: limits, deposit: 10_000 });
    const adversary = new Adversary(d, prng);
    let worst = 0n;
    d.exchange.onEvent(() => {
      for (const { size } of d.exchange.account("desk").positions) {
        const value = (size < 0n ? -size : size) as Fixed;
        if (value > worst) worst = value;
      }
    });
    for (let step = 0; step < 30; step += 1) {
      const orders = Array.from({ length: 1 + prng.int(4) }, () => ({
        ...adversary.order(),
        symbol: "BTC",
        size: fixed(prng.between(0.001, 0.12).toFixed(5)),
        price: fixed(prng.pick([49_900, 50_000, 50_100])),
      }));
      await Promise.all(orders.map((order) => d.gate.submit(order)));
      await d.clock.advance(6000);
    }
    const notional = worst * 50_000n;
    expect(
      notional <= limits.limits.maxPositionNotional,
      `seed ${seed}: ${worst}`,
    ).toBe(true);
    if (notional > largest) largest = notional;
  }
  // And it gets close to it.
  expect(largest).toBeGreaterThan(fixed(9500));
});
