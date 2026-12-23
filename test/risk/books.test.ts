import { describe, expect, it } from "vitest";
import { fixed, toNumber } from "../../src/base/fixed.ts";
import {
  drawdown,
  observeEquity,
  startCurve,
  transferEquity,
} from "../../src/risk/equity.ts";
import { liquidationDistance } from "../../src/risk/exposure.ts";
import { OrderTable } from "../../src/risk/order-table.ts";
import type { OrderState } from "../../src/venue/types.ts";
import { config, DAY, desk, failed, pass, START } from "./desk.ts";

const kinds = (gate: {
  status(): { differences: readonly { kind: string }[] };
}) => gate.status().differences.map((item) => item.kind);

describe("the equity curve", () => {
  it("keeps the peak, and starts the day at the higher of two estimates", () => {
    let curve = startCurve(START, fixed(100));
    curve = observeEquity(curve, START + 1, fixed(120));
    curve = observeEquity(curve, START + 2, fixed(90));
    expect(curve).toMatchObject({
      peak: fixed(120),
      dayStart: fixed(100),
      equity: fixed(90),
    });
    expect(toNumber(drawdown(curve.peak, curve.equity))).toBe(0.25);
    // Midnight is twelve hours on. Overnight the account lost 10.
    curve = observeEquity(curve, START + DAY / 2 - 1, fixed(90));
    expect(curve.dayStart).toBe(fixed(100));
    curve = observeEquity(curve, START + DAY / 2, fixed(80));
    expect(curve.dayStart).toBe(fixed(90));
    expect(observeEquity(curve, START + DAY * 1.5, fixed(95)).dayStart).toBe(
      fixed(95),
    );
  });

  it("does not go back a day when the clock does", () => {
    const curve = startCurve(START, fixed(100));
    const back = observeEquity(curve, START - DAY, fixed(50));
    expect(back).toMatchObject({ day: curve.day, dayStart: fixed(100) });
  });

  it("takes a transfer for neither a profit nor a loss", () => {
    let curve = startCurve(START, fixed(100));
    curve = observeEquity(curve, START, fixed(80));
    for (const amount of [80, -40, 1000, -79]) {
      const moved = transferEquity(curve, START, fixed(80), fixed(amount));
      expect(moved.equity).toBe(fixed(80 + amount));
      expect(toNumber(drawdown(moved.peak, moved.equity))).toBeCloseTo(0.2, 7);
      expect(moved.dayStart - moved.equity).toBe(fixed(20));
    }
    expect(() => transferEquity(curve, START, fixed(80), fixed(-81))).toThrow(
      "more was withdrawn",
    );
  });
});

describe("deposits and withdrawals", () => {
  it("hold back orders until they are recorded, and are no profit", async () => {
    const d = await desk();
    await pass(d.clock, d.gate.submit(d.order()));
    const before = d.gate.status().curve;
    d.exchange.deposit("desk", fixed(5000));
    expect(failed(d.gate.check(d.order()))).toEqual(["reconciliation"]);
    expect(kinds(d.gate)).toEqual(["balance-drift"]);
    expect(d.gate.status().curve.peak).toBe(before.peak);
    // The amount has to be the one that is there.
    await expect(d.gate.recordTransfer(fixed(4999), "ann")).rejects.toThrow(
      "does not explain",
    );
    await d.gate.recordTransfer(fixed(5000), "ann");
    expect(d.gate.check(d.order()).approved).toBe(true);
    const after = d.gate.status();
    expect(after.curve.equity - before.equity).toBe(fixed(5000));
    expect(after.dailyLoss).toBe(before.dayStart - before.equity);
    d.exchange.withdraw("desk", fixed(3000));
    await d.gate.recordTransfer(fixed(-3000), "ann");
    expect(d.gate.status().dailyLoss).toBe(before.dayStart - before.equity);
    // The same after a restart.
    const { curve } = d.gate.status();
    const again = await d.restart();
    expect(again.status().curve).toEqual(curve);
  });

  it("cannot be made up to hide a loss", async () => {
    const d = await desk();
    await pass(d.clock, d.gate.submit(d.order({ size: fixed("0.1") })));
    d.price("BTC", 45_000);
    const { dailyLoss } = d.gate.status();
    expect(dailyLoss).toBeGreaterThan(fixed(500));
    await expect(
      d.gate.recordTransfer(-dailyLoss as typeof dailyLoss, "ann"),
    ).rejects.toMatchObject({ code: "denied" });
    await expect(d.gate.recordTransfer(fixed(-1), "risk")).rejects.toThrow();
  });
});

describe("the high-water mark and the start of the day", () => {
  it("survive a restart", async () => {
    const d = await desk();
    await pass(d.clock, d.gate.submit(d.order({ size: fixed("0.1") })));
    d.price("BTC", 55_000);
    await d.gate.tick();
    const { peak, dayStart } = d.gate.status().curve;
    expect(peak).toBeGreaterThan(fixed(100_400));
    d.price("BTC", 51_000);
    await d.gate.tick();
    await d.gate.close();
    const again = await d.restart();
    expect(again.status().curve).toMatchObject({ peak, dayStart });
    await d.clock.advance(DAY);
    d.price("BTC", 51_000);
    const next = again.status().curve;
    expect(next.peak).toBe(peak);
    expect(next.dayStart).toBe(next.equity);
  });
});

describe("reconciliation", () => {
  it("agrees to the last unit through fills, fees, and funding", async () => {
    const d = await desk();
    for (const [side, size, price] of [
      ["buy", "0.07", 50_100],
      ["sell", "0.11", 49_900],
      ["buy", "0.03333", 50_100],
      ["sell", "0.00667", 49_900],
    ] as const) {
      await pass(
        d.clock,
        d.gate.submit(
          d.order({ side, size: fixed(size), price: fixed(price) }),
        ),
      );
      d.exchange.pushFunding("BTC", 0.00001234);
      d.price("BTC", 50_123);
      expect(d.gate.status().differences).toEqual([]);
    }
    expect((await d.records("funding")).length).toBeGreaterThan(2);
  });

  it("waits for a fill that is late, and takes a lost one for a break", async () => {
    const d = await desk();
    // Fills are dropped on the way to the gate.
    let drop = true;
    const deaf = Object.create(d.venue) as typeof d.venue;
    deaf.subscribe = (listener) =>
      d.venue.subscribe((event) => {
        if (!(drop && event.type === "fill")) listener(event);
      });
    for (const name of [
      "account",
      "openOrders",
      "order",
      "place",
      "cancel",
      "cancelAll",
      "book",
      "markPrice",
      "instruments",
    ] as const) {
      Object.defineProperty(deaf, name, {
        value: (d.venue[name] as (...args: unknown[]) => unknown).bind(d.venue),
      });
    }
    await d.gate.close();
    const gate = await d.restart({ venue: deaf });
    await pass(d.clock, gate.submit(d.order()));
    expect(gate.status().differences).toEqual([
      {
        kind: "missing-fill",
        subject: "o1",
        expected: "0",
        actual: "0.02",
      },
    ]);
    expect(gate.killState().engaged).toBe(false);
    expect(failed(gate.check(d.order()))).toContain("reconciliation");
    await d.clock.advance(9000);
    d.price("BTC", 50_000);
    await gate.tick();
    expect(gate.killState().engaged).toBe(false);
    await d.clock.advance(2000);
    d.price("BTC", 50_000);
    await gate.tick();
    expect(gate.status().kill.causes).toEqual(["reconciliation"]);
    await expect(gate.release("ann")).rejects.toThrow("missing-fill o1");
    // A person looks at the venue and takes it for the truth.
    drop = false;
    await gate.adopt("ann", "the feed was down");
    expect(gate.status().differences).toEqual([]);
    await gate.release("ann");
    expect(gate.check(d.order()).approved).toBe(true);
  });

  it("finds a position that nothing explains", async () => {
    const d = await desk();
    await d.gate.close();
    // Somebody trades while no gate is there to hear it.
    await d.venue.place(d.order());
    const gate = await d.restart();
    expect(kinds(gate)).toEqual(["position-mismatch"]);
    expect(failed(gate.check(d.order()))).toEqual(["reconciliation"]);
    await expect(gate.adopt("ann", "mine")).rejects.toThrow("kill switch");
    await pass(d.clock, gate.kill("whose is this", "ann"));
    await gate.adopt("ann", "mine");
    // What it cost is a loss of this account all the same.
    const { curve, differences } = gate.status();
    expect(differences).toEqual([]);
    expect(curve.peak).toBe(fixed(100_000));
    expect(curve.equity).toBeLessThan(fixed(100_000));
  });

  it("engages the switch on a fill of an order it never approved", async () => {
    const d = await desk();
    await d.venue.place(d.order());
    await d.gate.tick();
    expect(d.gate.status().kill.causes).toEqual(["reconciliation"]);
    expect(kinds(d.gate)).toEqual(["unknown-order"]);
  });
});

it("takes an order that the venue has forgotten for one without an answer", () => {
  const table = new OrderTable();
  const order = {
    clientId: "a",
    symbol: "BTC",
    side: "buy",
    size: fixed(1),
    price: fixed(1),
    tif: "gtc",
    reduceOnly: false,
  } as const;
  let state: OrderState | undefined = {
    orderId: "1",
    request: order,
    status: "open",
    filled: fixed(0),
    averagePrice: fixed(0),
    createdAt: 0,
    updatedAt: 0,
  };
  const venue = { order: () => state };
  table.reserve(order, 0);
  expect(table.refresh(venue, 0, 100)).toEqual([]);
  expect(table.open()).toMatchObject([{ inFlight: false }]);
  state = undefined;
  expect(table.refresh(venue, 1000, 100)).toEqual([]);
  expect(table.open()).toMatchObject([{ inFlight: true }]);
  expect(table.refresh(venue, 1099, 100)).toEqual([]);
  expect(table.refresh(venue, 1100, 100)).toEqual([
    { clientId: "a", ending: "absent", filled: 0n },
  ]);
});

it("measures the liquidation price as the exchange does", async () => {
  const d = await desk({
    deposit: 10_000,
    config: config({
      maxOrderNotional: fixed(20_000),
      maxPositionNotional: fixed(20_000),
      maxLeverage: 5,
      maxVar: 1,
      minLiquidationDistance: 0.01,
    }),
  });
  await pass(d.clock, d.gate.submit(d.order({ size: fixed("0.3") })));
  const [position] = d.venue.account().positions;
  if (position?.liquidationPrice === undefined) throw new Error("no price");
  const theirs = 1 - toNumber(position.liquidationPrice) / 50_000;
  // The smallest order there is, whose own weight is one part in 1,500.
  const { findings } = d.gate.check(
    d.order({ size: fixed("0.0002"), price: fixed(50_000) }),
  );
  const ours = Number(
    findings.find((item) => item.check === "liquidation-distance")?.observed,
  );
  expect(ours).toBeLessThanOrEqual(theirs + 1e-6);
  expect(Math.abs(ours - theirs)).toBeLessThan(0.002);
  // The formula alone, without the price that the venue names.
  const value = fixed(15_000);
  const range = { symbol: "BTC", now: value, low: value, high: value };
  const { equity } = d.venue.account();
  const alone = liquidationDistance(
    [{ ...range, maxLeverage: 40 }],
    equity,
    fixed(0),
  );
  expect(toNumber(alone ?? fixed(0))).toBeCloseTo(theirs, 5);
});
