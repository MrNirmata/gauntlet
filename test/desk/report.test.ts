import { expect, it } from "vitest";
import { fixed } from "../../src/base/fixed.ts";
import { explainOrder } from "../../src/desk/explain.ts";
import { reportOf } from "../../src/desk/report.ts";
import { agentWorld } from "./agent-world.ts";

// The mark is 100 and the book is 99.98 to 100.02. The fee is 0.045%.
it("has the cost of an order as one works it out by hand", async () => {
  const it = await agentWorld();
  await it.call("propose_order", it.order({ client_id: "in" }));
  // The refused one has two things wrong with it.
  await it.call("propose_order", it.order({ size: "500", price: "120" }));
  const out = { side: "sell", price: "99.9", reduce_only: true };
  await it.world.clock.advance(61_000);
  it.world.quote("AAA", 103);
  const sell = it.order({ ...out, client_id: "out", price: "102.5" });
  expect((await it.call("propose_order", sell)).ok).toBe(true);
  await it.world.clock.advance(61_000);
  await it.gate.tick();

  const { journal } = it.world;
  // One more, after the last look at the equity.
  await it.call("propose_order", it.order({ size: "1", price: "103.1" }));

  const bought = await explainOrder(journal, "in");
  expect(bought).toMatchObject({
    filled: fixed(10),
    averagePrice: fixed("100.02"),
    // 10 units, 0.02 from the middle, and 0.00045 of 1000.2.
    costs: { spread: fixed("-0.2"), impact: 0n, fee: fixed("-0.45009") },
  });
  const sold = await explainOrder(journal, "agent/mallory/out");
  expect(sold).toMatchObject({
    averagePrice: fixed("102.98"),
    costs: { spread: fixed("-0.2"), impact: 0n, fee: fixed("-0.46341") },
  });

  const { account, orders, stage } = await reportOf(journal, "agents");
  expect(stage).toBeUndefined();
  expect(orders).toMatchObject({ approved: 3 });
  expect(orders.refusedBy).toMatchObject({ policy: 1 });
  expect(account?.parts).toEqual({
    price: fixed(30),
    spread: fixed("-0.4"),
    impact: 0n,
    fee: fixed("-0.9135"),
    funding: 0n,
  });
  // 1029.8 came in and 1000.2 went out, less both fees.
  expect(account?.change).toBe(fixed("28.6865"));
  expect(account).toMatchObject({ unexplained: 0n, fills: 2, later: 1 });
  expect(account?.net).toBeCloseTo(28.6865 / 100_000, 12);
  expect(account?.gross).toBeCloseTo(30 / 100_000, 12);
});
