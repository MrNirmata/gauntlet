import { describe, expect, it } from "vitest";
import { type Fixed, fixed } from "../../src/base/fixed.ts";
import { callerGate } from "../../src/risk/caller.ts";
import type { OrderRequest } from "../../src/venue/types.ts";
import { config, desk, failed, pass, START } from "./desk.ts";

describe("reservations", () => {
  it("lets one of two orders through that fit alone and not together", async () => {
    const d = await desk({
      config: config({ maxPositionNotional: fixed(7000) }),
    });
    const [first, second] = await pass(
      d.clock,
      Promise.all([
        d.gate.submit(d.order({ size: fixed("0.1") })),
        d.gate.submit(d.order({ size: fixed("0.1") })),
      ]),
    );
    expect(first.decision.approved).toBe(true);
    expect(failed(second.decision)).toEqual(["position-notional"]);
    expect(d.venue.account().positions[0]?.size).toBe(fixed("0.1"));
  });

  it("counts four open orders against the fifth", async () => {
    const d = await desk({
      config: config({ maxPositionNotional: fixed(19_000) }),
    });
    const resting = () =>
      d.gate.submit(
        d.order({ size: fixed("0.08"), price: fixed(49_000), tif: "gtc" }),
      );
    for (let count = 0; count < 4; count += 1) {
      expect((await pass(d.clock, resting())).order?.status).toBe("open");
    }
    const fifth = await pass(d.clock, resting());
    expect(failed(fifth.decision)).toEqual(["position-notional"]);
    // The other side has its own room.
    const other = d.order({
      side: "sell",
      size: fixed("0.08"),
      price: fixed(51_000),
      tif: "gtc",
    });
    expect((await pass(d.clock, d.gate.submit(other))).order?.status).toBe(
      "open",
    );
    await pass(d.clock, d.gate.cancel("o1"));
    expect((await pass(d.clock, resting())).order?.status).toBe("open");
  });

  it("gives the room back after a rejection, a cancel, and a fill that closes", async () => {
    const d = await desk({
      config: config({ maxPositionNotional: fixed(5100) }),
    });
    const whole = (changes: Partial<OrderRequest> = {}) =>
      pass(d.clock, d.gate.submit(d.order({ size: fixed("0.1"), ...changes })));
    // Would take, so the venue rejects it.
    const rejected = await whole({ tif: "post-only" });
    expect(rejected.decision.approved).toBe(true);
    expect(rejected.order).toMatchObject({
      status: "rejected",
      reject: "would-take",
    });
    // Nothing to trade with at this price.
    const cancelled = await whole({ price: fixed(49_000) });
    expect(cancelled.order?.status).toBe("cancelled");
    expect((await whole()).order?.status).toBe("filled");
    expect((await whole()).decision.approved).toBe(false);
    const closed = await whole({
      side: "sell",
      price: fixed(49_900),
      reduceOnly: true,
    });
    expect(closed.order?.status).toBe("filled");
    expect((await whole()).order?.status).toBe("filled");
  });

  it("does not let reduce-only orders add up past the position", async () => {
    const d = await desk();
    await pass(d.clock, d.gate.submit(d.order({ size: fixed("0.1") })));
    const stop = (size: string) =>
      pass(
        d.clock,
        d.gate.submit(
          d.order({
            side: "sell",
            size: fixed(size),
            price: fixed(47_500),
            tif: "gtc",
            reduceOnly: true,
            trigger: { price: fixed(48_000), kind: "stop" },
          }),
        ),
      );
    expect((await stop("0.06")).order?.status).toBe("pending-trigger");
    expect(failed((await stop("0.05")).decision)).toEqual([
      "position-notional",
    ]);
    expect((await stop("0.04")).order?.status).toBe("pending-trigger");
  });
});

describe("an order without an answer", () => {
  const limits = config({ maxPositionNotional: fixed(5100) });

  it("keeps its room when the request is lost, until the venue has not shown it for long enough", async () => {
    const d = await desk({ config: limits });
    d.venue.arrangeFault("place", "lose-request");
    const order = d.order({ size: fixed("0.1") });
    const lost = await pass(d.clock, d.gate.submit(order));
    expect(lost.decision.approved).toBe(true);
    expect(lost.order).toBeUndefined();
    const next = () =>
      pass(d.clock, d.gate.submit(d.order({ size: fixed("0.1") })));
    expect(failed((await next()).decision)).toContain("position-notional");
    // The same id is not a second try.
    const again = await pass(d.clock, d.gate.submit(order));
    expect(failed(again.decision)).toContain("duplicate-order");
    await d.clock.advance(29_000);
    d.price("BTC", 50_000);
    expect((await next()).decision.approved).toBe(false);
    await d.clock.advance(2000);
    d.price("BTC", 50_000);
    expect((await next()).order?.status).toBe("filled");
    expect((await d.records("order-ended")).map((item) => item.data)).toEqual([
      { clientId: "o1", ending: "absent", filled: "0" },
      expect.objectContaining({ ending: "filled" }),
    ]);
  });

  it("is found by its client id when only the answer was lost", async () => {
    const d = await desk({ config: limits });
    d.venue.arrangeFault("place", "lose-response");
    const lost = await pass(
      d.clock,
      d.gate.submit(d.order({ size: fixed("0.1") })),
    );
    expect(lost.decision.approved).toBe(true);
    d.price("BTC", 50_000);
    await d.gate.tick();
    expect(d.gate.status()).toMatchObject({ openOrders: [], differences: [] });
    expect(d.venue.account().positions[0]?.size).toBe(fixed("0.1"));
  });

  it("sends each approved order once, whatever comes back", async () => {
    const d = await desk({
      config: config({}, { maxVenueErrors: 1000 }),
      venue: {
        faults: {
          rates: { "lose-request": 0.2, "lose-response": 0.2, refuse: 0.2 },
        },
      },
    });
    const sent: string[] = [];
    const place = d.venue.place.bind(d.venue);
    d.venue.place = (order) => {
      sent.push(order.clientId);
      return place(order);
    };
    const approved: string[] = [];
    for (let count = 0; count < 40; count += 1) {
      d.price("BTC", 50_000);
      const { decision } = await pass(
        d.clock,
        d.gate.submit(d.order({ size: fixed("0.001") })),
      );
      if (decision.approved) approved.push(decision.order.clientId);
    }
    expect(approved.length).toBeGreaterThan(10);
    expect(sent).toEqual(approved);
  });
});

describe("a caller that means harm", () => {
  it("is refused with every kind of number that is not a size", async () => {
    const d = await desk();
    const bad: unknown[] = [
      0n,
      -1n,
      -fixed("0.1"),
      10n ** 40n,
      0.1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "0.1",
      null,
      undefined,
      { valueOf: () => fixed("0.1") },
    ];
    for (const field of ["size", "price"]) {
      for (const value of bad) {
        const order = { ...d.order(), [field]: value } as OrderRequest;
        const { decision, order: placed } = await pass(
          d.clock,
          d.gate.submit(order),
        );
        expect(failed(decision), `${field} ${String(value)}`).toContain(
          "malformed-order",
        );
        expect(placed).toBeUndefined();
      }
    }
    for (const input of [null, undefined, 5, "order", [], {}] as never[]) {
      const { decision } = await d.gate.submit(input);
      expect(decision.approved).toBe(false);
      expect(decision.findings).toHaveLength(21);
    }
    expect(d.venue.account().positions).toEqual([]);
  });

  it("cannot name a symbol in another way", async () => {
    const d = await desk();
    for (const symbol of ["btc", "BTC ", "BTC\u200b", "ВТС", "__proto__", ""]) {
      const { decision } = await d.gate.submit(d.order({ symbol }));
      expect(decision.approved, symbol).toBe(false);
    }
  });

  it("cannot change an order after it was looked at", async () => {
    const d = await desk();
    const order = { ...d.order() } as { size: Fixed };
    const pending = d.gate.submit(order as OrderRequest);
    order.size = fixed(5);
    const { decision, order: placed } = await pass(d.clock, pending);
    expect(placed?.request.size).toBe(fixed("0.02"));
    expect(() => {
      (decision.order as { size: Fixed }).size = fixed(5);
    }).toThrow(TypeError);
  });

  it("cannot answer differently the second time it is asked", async () => {
    const d = await desk();
    let reads = 0;
    const order = {
      ...d.order(),
      get size() {
        reads += 1;
        return reads === 1 ? fixed("0.02") : fixed(5);
      },
    };
    const { order: placed } = await pass(d.clock, d.gate.submit(order));
    expect(reads).toBe(1);
    expect(placed?.filled).toBe(fixed("0.02"));
  });

  it("cannot misspell a field, or use the ids that flatten", async () => {
    const d = await desk();
    const typo = { ...d.order(), reduceonly: true } as OrderRequest;
    expect(failed(d.gate.check(typo))).toContain("malformed-order");
    const flatten = d.order({ clientId: "flatten:1" });
    expect(failed(d.gate.check(flatten))).toContain("malformed-order");
  });

  it("cannot use an id twice, with the same content or another", async () => {
    const d = await desk();
    const order = d.order({ tif: "gtc", price: fixed(49_000) });
    await pass(d.clock, d.gate.submit(order));
    for (const again of [order, { ...order, size: fixed("0.03") }]) {
      const { decision } = await d.gate.submit(again);
      expect(failed(decision)).toEqual(["duplicate-order"]);
    }
    await pass(d.clock, d.gate.cancel(order.clientId));
    const { decision } = await d.gate.submit(order);
    expect(failed(decision)).toEqual(["duplicate-order"]);
    const other = await d.restart();
    expect(failed(other.check(order))).toEqual(["duplicate-order"]);
  });

  it("cannot raise the limits it reads, or reach what a person does", async () => {
    const d = await desk();
    const caller = callerGate(d.gate);
    expect(() => {
      (caller.limits as { maxOrderNotional: Fixed }).maxOrderNotional =
        fixed(1e9);
    }).toThrow(TypeError);
    expect(Object.keys(caller).sort()).toEqual([
      "cancel",
      "check",
      "kill",
      "killState",
      "limits",
      "limitsDigest",
      "submit",
    ]);
  });

  it("cannot get past a limit by splitting an order", async () => {
    const d = await desk({
      config: config({ maxPositionNotional: fixed(5000) }),
    });
    const parts = Array.from({ length: 60 }, () =>
      d.gate.submit(d.order({ size: fixed("0.005"), price: fixed(50_010) })),
    );
    const results = await pass(d.clock, Promise.all(parts));
    const approved = results.filter((item) => item.decision.approved);
    // 0.005 at 50,010 is 250.05, and twenty of those are above 5,000.
    expect(approved).toHaveLength(19);
    expect(d.venue.account().positions[0]?.size).toBe(fixed("0.095"));
  });
});

it("asks without reserving anything", async () => {
  const d = await desk({
    config: config({ maxPositionNotional: fixed(5100) }),
  });
  for (let count = 0; count < 3; count += 1) {
    const decision = d.gate.check(d.order({ size: fixed("0.1") }));
    expect(decision.approved).toBe(true);
  }
  await pass(d.clock, d.gate.submit(d.order({ size: fixed("0.1") })));
  expect(d.gate.check(d.order({ size: fixed("0.1") })).approved).toBe(false);
  await d.gate.tick();
  const records = await d.records("decision");
  expect(
    records.map((item) => (item.data as { dryRun: boolean }).dryRun),
  ).toEqual([true, true, true, false, true]);
});

it("refuses to open a second gate that would count only its own orders", async () => {
  const d = await desk();
  const second = await d.restart();
  await pass(d.clock, second.submit(d.order()));
  // The first one writes, finds that it is not alone, and stops for good.
  await expect(pass(d.clock, d.gate.submit(d.order()))).rejects.toMatchObject({
    code: "conflict",
  });
  expect(d.gate.killState()).toMatchObject({ engaged: true, by: "risk" });
  expect(d.gate.check(d.order()).approved).toBe(false);
  await expect(d.gate.release("ann")).rejects.toMatchObject({ code: "denied" });
});

it("refuses with old market data, and with data that cannot be read", async () => {
  const d = await desk({
    venue: {
      faults: {
        windows: [
          { kind: "stale-data", from: START + 1000, to: START + 20_000 },
          {
            kind: "outage",
            operations: ["read"],
            from: START + 30_000,
            to: START + 40_000,
          },
        ],
      },
    },
  });
  await d.clock.advance(800);
  expect(failed(d.gate.check(d.order()))).toEqual([]);
  await d.clock.advance(9200);
  expect(failed(d.gate.check(d.order()))).toEqual(["stale-market"]);
  await d.clock.advance(15_000);
  // The picture taken in the middle of this is replaced half a second later.
  d.price("BTC", 50_000);
  await d.clock.advance(600);
  expect(failed(d.gate.check(d.order()))).toEqual([]);
  await d.clock.advance(10_000);
  expect(failed(d.gate.check(d.order()))).toContain("stale-account");
  await d.clock.advance(10_000);
  // The picture taken in the middle of this is replaced half a second later.
  d.price("BTC", 50_000);
  await d.clock.advance(600);
  expect(failed(d.gate.check(d.order()))).toEqual([]);
});
