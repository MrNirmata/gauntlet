import { describe, expect, it } from "vitest";
import { type Fixed, fixed, toNumber } from "../../src/base/fixed.ts";
import { fundingRate, premiumOf } from "../../src/venue/market.ts";
import { BTC, HYPERLIQUID_FEES, perpMarket } from "../../src/venue/rules.ts";
import { feeRates } from "../../src/venue/trader.ts";
import { sizeOf, type World, world } from "./world.ts";

// Every number here is worked out by hand in the comment next to it, at the
// base fee tier: taker 0.045%, maker 0.015%.

function trade(
  w: World,
  buyer: string,
  seller: string,
  size: number,
  price: number,
): void {
  w.order(seller, "sell", size, price);
  w.order(buyer, "buy", size, price, { tif: "ioc" });
}

function balanceOf(w: World, id: string): Fixed {
  return w.exchange.account(id).balance;
}

describe("fees and results", () => {
  it("charges the taker 0.045% and the maker 0.015% of the notional", () => {
    const w = world();
    w.join("maker", 10_000);
    w.join("taker", 10_000);
    trade(w, "taker", "maker", 0.1, 50_000);
    // 0.1 * 50000 = 5000. 5000 * 0.00045 = 2.25, 5000 * 0.00015 = 0.75.
    expect(balanceOf(w, "taker")).toBe(fixed("9997.75"));
    expect(balanceOf(w, "maker")).toBe(fixed("9999.25"));
    expect(w.exchange.feesCollected).toBe(fixed(3));
  });

  it("rounds a fee up to the next unit", () => {
    const w = world({
      markets: [
        perpMarket("BTC", {
          sizeDecimals: 5,
          maxLeverage: 40,
          minNotional: fixed(0),
        }),
      ],
    });
    w.join("maker", 100);
    w.join("taker", 100);
    trade(w, "taker", "maker", 0.00001, 50_001);
    // 0.50001 * 0.00045 = 0.0002250045.
    expect(balanceOf(w, "taker")).toBe(fixed("99.99977499"));
  });

  it("keeps the entry price when part is closed and books the difference", () => {
    const w = world();
    w.join("a", 100_000);
    w.join("b", 100_000);
    trade(w, "a", "b", 1, 50_000);
    trade(w, "a", "b", 1, 51_000);
    trade(w, "b", "a", 0.5, 52_000);
    const [position] = w.exchange.account("a").positions;
    // Average 50500. Half a coin sold at 52000 makes 750.
    expect(position?.entryPrice).toBe(fixed(50_500));
    expect(position?.size).toBe(fixed("1.5"));
    // Fees: 22.5 and 22.95 as taker, 26000 * 0.00015 = 3.9 as maker.
    expect(balanceOf(w, "a")).toBe(fixed("100700.65"));
    // At the mark of 50000 the rest is 1.5 * -500 = -750.
    expect(position?.unrealizedPnl).toBe(fixed(-750));
  });

  it("opens the other way with what is left when an order is larger than the position", () => {
    const w = world();
    w.join("a", 100_000);
    w.join("b", 100_000);
    trade(w, "a", "b", 1, 50_000);
    trade(w, "b", "a", 3, 50_400);
    const [position] = w.exchange.account("a").positions;
    expect(position?.size).toBe(fixed(-2));
    expect(position?.entryPrice).toBe(fixed(50_400));
    // +400 realized, 22.5 taker fee, 151200 * 0.00015 = 22.68 maker fee.
    expect(balanceOf(w, "a")).toBe(fixed("100354.82"));
  });

  it("moves to the next fee tier at the end of the day and not before", () => {
    const w = world();
    w.join("a", 10_000_000);
    w.join("b", 10_000_000);
    // 101 * 50000 = 5.05 million.
    trade(w, "a", "b", 101, 50_000);
    const before = balanceOf(w, "a");
    trade(w, "a", "b", 1, 50_000);
    expect(before - balanceOf(w, "a")).toBe(fixed("22.5"));
    w.clock.set(w.clock.now() + 86_400_000);
    const after = balanceOf(w, "a");
    trade(w, "a", "b", 1, 50_000);
    // 0.04% from five million on.
    expect(after - balanceOf(w, "a")).toBe(fixed(20));
    // Fourteen days later the volume has left the window.
    w.clock.set(w.clock.now() + 15 * 86_400_000);
    const later = balanceOf(w, "a");
    trade(w, "a", "b", 1, 50_000);
    expect(later - balanceOf(w, "a")).toBe(fixed("22.5"));
  });

  it("pays a rebate to a maker with more than its share of the volume", () => {
    const rates = feeRates(HYPERLIQUID_FEES, fixed(600_000_000), 0.016);
    expect(rates).toEqual({
      taker: fixed("0.00028"),
      maker: fixed("-0.00002"),
    });
    expect(feeRates(HYPERLIQUID_FEES, fixed(5_000_000), 0.005)).toEqual({
      taker: fixed("0.00045"),
      maker: fixed("0.00015"),
    });
  });
});

describe("margin", () => {
  it("names the liquidation price of isolated positions", () => {
    const w = world();
    for (const id of ["long", "short"]) {
      w.join(id, 10_000);
      w.exchange.setIsolated(id, "BTC", true);
      w.exchange.setLeverage(id, "BTC", 20);
    }
    trade(w, "long", "short", 1, 50_000);
    const [long] = w.exchange.account("long").positions;
    const [short] = w.exchange.account("short").positions;
    expect(long?.marginUsed).toBe(fixed(2500));
    // The documented formula: 50000 - (2500 - 625) / (1 - 1/80)
    // = 48101.2658227848..., rounded towards the position.
    expect(long?.liquidationPrice).toBe(fixed("48101.26582279"));
    // 50000 + 1875 / (1 + 1/80) = 51851.851851851...
    expect(short?.liquidationPrice).toBe(fixed("51851.85185185"));
  });

  it("names a cross liquidation price that leverage does not move", () => {
    const w = world();
    w.join("a", 10_000);
    w.join("b", 1_000_000);
    trade(w, "a", "b", 1, 50_000);
    // Balance 9977.5: (50000 - 9977.5) * 80 / 79 = 40529.11392405...
    const expected = fixed("40529.11392406");
    expect(w.exchange.account("a").positions[0]?.liquidationPrice).toBe(
      expected,
    );
    w.exchange.setLeverage("a", "BTC", 10);
    expect(w.exchange.account("a").positions[0]?.liquidationPrice).toBe(
      expected,
    );
    // More collateral than the position is worth: no price liquidates it.
    w.exchange.deposit("a", fixed(50_000));
    expect(
      w.exchange.account("a").positions[0]?.liquidationPrice,
    ).toBeUndefined();
  });

  it("uses the tier of the notional and its deduction", () => {
    const w = world();
    w.join("whale", 20_000_000);
    w.join("b", 200_000_000);
    for (const id of ["whale", "b"]) w.exchange.setLeverage(id, "BTC", 20);
    trade(w, "whale", "b", 4000, 50_000);
    const account = w.exchange.account("whale");
    // 200M * 2.5% - 150M * (2.5% - 1.25%) = 5M - 1.875M.
    expect(account.maintenanceMargin).toBe(fixed(3_125_000));
    // Equity 19.91M after the fee of 90000.
    // (200M - 19.91M - 1.875M) / (4000 * 0.975) = 45696.153846...
    expect(account.positions[0]?.liquidationPrice).toBe(
      fixed("45696.15384616"),
    );
  });

  it("agrees with the exchange about the price at which it liquidates", () => {
    const w = world();
    w.join("a", 10_000);
    w.join("b", 1_000_000);
    trade(w, "a", "b", 1, 50_000);
    // The mark has one decimal. 40529.2 is above the price, 40529.1 below.
    w.mark("40529.2");
    expect(sizeOf(w.exchange, "a")).toBe(fixed(1));
    w.order("b", "buy", 1, 40_500);
    w.mark("40529.1");
    expect(sizeOf(w.exchange, "a")).toBe(fixed(0));
  });

  it("refuses a withdrawal below a tenth of the notional", () => {
    const w = world();
    w.join("a", 10_000);
    w.join("b", 1_000_000);
    trade(w, "a", "b", 1, 50_000);
    // The initial margin at 40x is 1250, a tenth of the notional is 5000.
    // 9977.5 - 5000 = 4977.5 may leave.
    expect(() => w.exchange.withdraw("a", fixed("4977.50000001"))).toThrow(
      "in use",
    );
    w.exchange.withdraw("a", fixed("4977.5"));
    expect(balanceOf(w, "a")).toBe(fixed(5000));
  });

  it("moves margin into and out of an isolated position within its limits", () => {
    const w = world();
    w.join("a", 10_000);
    w.join("b", 1_000_000);
    w.exchange.setIsolated("a", "BTC", true);
    w.exchange.setLeverage("a", "BTC", 10);
    trade(w, "a", "b", 1, 50_000);
    const { exchange } = w;
    // 10000 - 22.5 - 5000 is free.
    expect(exchange.account("a").freeMargin).toBe(fixed("4977.5"));
    expect(() => exchange.transferMargin("a", "BTC", fixed(4978))).toThrow(
      "free margin",
    );
    exchange.transferMargin("a", "BTC", fixed(1000));
    expect(exchange.account("a").positions[0]?.marginUsed).toBe(fixed(6000));
    expect(() =>
      exchange.transferMargin("a", "BTC", fixed("-1000.00000001")),
    ).toThrow("needs its margin");
    exchange.transferMargin("a", "BTC", fixed(-1000));
    // Going down to 5x asks for 10000, and 5000 more are not there.
    expect(() => exchange.setLeverage("a", "BTC", 5)).toThrow("free margin");
    exchange.setLeverage("a", "BTC", 8);
    expect(exchange.account("a").positions[0]?.marginUsed).toBe(fixed(6250));
    expect(exchange.audit().difference).toBe(0n);
  });
});

describe("funding", () => {
  it("follows the documented formula", () => {
    // The example of the documentation: a premium of 1% gives 0.95% for
    // eight hours. An eighth of that is paid each hour.
    expect(fundingRate(0.01)).toBeCloseTo(0.0095 / 8, 15);
    // Inside the clamp only the interest rate is left.
    expect(fundingRate(0)).toBeCloseTo(0.0000125, 15);
    expect(fundingRate(0.0003)).toBeCloseTo(0.0000125, 15);
    expect(fundingRate(-0.01)).toBeCloseTo(-0.0095 / 8, 15);
    expect(fundingRate(0.2)).toBe(0.005);
    expect(fundingRate(-0.2)).toBe(-0.005);
  });

  it("measures the premium from the impact prices to the oracle", () => {
    expect(premiumOf(100, 101, 102)).toBeCloseTo(0.01, 15);
    expect(premiumOf(100, 97, 98)).toBeCloseTo(-0.02, 15);
    // The oracle lies between the two.
    expect(premiumOf(100, 99, 101)).toBe(0);
    expect(premiumOf(100, undefined, undefined)).toBe(0);
  });

  it("pays size times oracle price times rate from longs to shorts", () => {
    const w = world();
    w.join("long", 100_000);
    w.join("short", 100_000);
    trade(w, "long", "short", 1, 50_000);
    const long = balanceOf(w, "long");
    const short = balanceOf(w, "short");
    w.exchange.pushMark("BTC", fixed(50_100), fixed(50_000));
    w.exchange.pushFunding("BTC", 0.0000125);
    // 1 * 50000 * 0.0000125 = 0.625, at the oracle price and not the mark.
    expect(long - balanceOf(w, "long")).toBe(fixed("0.625"));
    expect(balanceOf(w, "short") - short).toBe(fixed("0.625"));
    expect(w.exchange.account("long").positions[0]?.fundingPaid).toBe(
      fixed("0.625"),
    );
    expect(w.exchange.account("short").positions[0]?.fundingPaid).toBe(
      fixed("-0.625"),
    );
  });

  it("gives the rounding of a payment to the insurance fund", () => {
    const w = world();
    for (const id of ["a", "b", "short"]) w.join(id, 100_000);
    trade(w, "a", "short", 0.00033, 50_000);
    trade(w, "b", "short", 0.00033, 50_000);
    const before = ["a", "b", "short"].map((id) => balanceOf(w, id));
    w.exchange.pushFunding("BTC", 0.000000123457);
    // 16.5 * 0.000000123457 = 0.00000203704..., so each long pays 204 units
    // and the short gets 407 of the 408.
    const [a, b, short] = ["a", "b", "short"].map(
      (id, index) => balanceOf(w, id) - (before[index] as bigint),
    );
    expect([a, b, short]).toEqual([-204n, -204n, 407n]);
    expect(w.exchange.insuranceFund - fixed(1_000_000)).toBe(1n);
  });

  it("averages the samples of the hour and settles on the hour", () => {
    const w = world({ pricing: "internal" });
    w.join("long", 10_000_000);
    w.join("short", 10_000_000);
    // Both sides stand 1% over the oracle, deep enough for the impact size.
    w.order("long", "buy", 1, 50_500);
    w.order("short", "sell", 1, 50_501);
    w.order("short", "sell", 1, 50_500);
    w.order("long", "buy", 1, 50_500);
    w.clock.set(w.clock.now() + 3_599_999);
    w.exchange.advance();
    expect(w.events.some((event) => event.type === "funding")).toBe(false);
    w.clock.set(w.clock.now() + 1);
    w.exchange.advance();
    const [funding] = w.events.filter((event) => event.type === "funding");
    expect(funding?.premium).toBeCloseTo(0.01, 12);
    expect(funding?.rate).toBe(0.0011875);
  });
});

describe("liquidation", () => {
  // Long 1 BTC from 50000 at 20x with 2500 of isolated margin. The
  // maintenance margin is an eightieth of the notional.
  function isolatedLong(insuranceFund = 1_000_000): World {
    const w = world({ insuranceFund });
    w.join("long", 5000);
    w.join("short", 1_000_000);
    w.join("bidder", 1_000_000);
    w.exchange.setIsolated("long", "BTC", true);
    w.exchange.setLeverage("long", "BTC", 20);
    trade(w, "long", "short", 1, 50_000);
    return w;
  }

  it("sells through the book first and gives back what is left", () => {
    const w = isolatedLong();
    w.order("bidder", "buy", 2, 47_900);
    // Equity 500, maintenance 600, two thirds of it 400.
    w.mark(48_000);
    expect(sizeOf(w.exchange, "long")).toBe(fixed(0));
    // 2500 - 2100 - 47900 * 0.00045 = 378.445 comes back to 2477.5.
    expect(balanceOf(w, "long")).toBe(fixed("2855.945"));
    expect(sizeOf(w.exchange, "bidder")).toBe(fixed(1));
  });

  it("does not sell below the price that uses up the margin", () => {
    const w = isolatedLong();
    // The bankruptcy price is (48000 - 500) / 0.99955 = 47521.39.
    w.order("bidder", "buy", 2, 47_521);
    w.mark(48_000);
    expect(sizeOf(w.exchange, "long")).toBe(fixed(1));
    expect(sizeOf(w.exchange, "bidder")).toBe(fixed(0));
  });

  it("hands the position and its margin to the vault below two thirds", () => {
    const w = isolatedLong();
    // Equity 300, maintenance 597.5, two thirds of it 398.33.
    w.mark(47_800);
    expect(sizeOf(w.exchange, "long")).toBe(fixed(0));
    // Only the isolated margin is gone.
    expect(balanceOf(w, "long")).toBe(fixed("2477.5"));
    expect(w.exchange.insuranceFund).toBe(fixed(1_000_300));
    expect(sizeOf(w.exchange, "vault")).toBe(fixed(1));
    // A fifth goes to the book with each sample, five seconds apart.
    w.order("bidder", "buy", 2, 47_700);
    w.clock.set(w.clock.now() + 5000);
    expect(sizeOf(w.exchange, "vault")).toBe(fixed("0.8"));
    expect(w.exchange.audit().difference).toBe(0n);
  });

  it("closes the best placed winner at the mark before when the margin is gone", () => {
    const w = isolatedLong();
    w.join("other", 100_000);
    w.join("late", 100_000);
    // A second winner with more leverage on its collateral.
    trade(w, "bidder", "other", 1, 50_000);
    trade(w, "bidder", "late", 1, 48_500);
    w.mark(48_500);
    // Equity 2500 - 3000 = -500.
    w.mark(47_000);
    expect(sizeOf(w.exchange, "long")).toBe(fixed(0));
    // Closed at 48500: 2500 - 1500 = 1000 comes back.
    expect(balanceOf(w, "long")).toBe(fixed("3477.5"));
    expect(sizeOf(w.exchange, "other")).toBe(fixed(0));
    expect(sizeOf(w.exchange, "short")).toBe(fixed(-1));
    expect(sizeOf(w.exchange, "late")).toBe(fixed(-1));
    expect(w.exchange.audit().difference).toBe(0n);
  });

  it("liquidates before a stop at the same mark can trade", () => {
    const w = isolatedLong();
    w.order("bidder", "buy", 2, 47_900);
    const stop = w.order("long", "sell", 1, 47_000, {
      reduceOnly: true,
      trigger: { price: fixed(49_000), kind: "stop" },
    });
    w.mark(48_000);
    expect(w.exchange.order("long", stop.request.clientId)?.cancelReason).toBe(
      "liquidated",
    );
    const fills = w.events.filter((event) => event.type === "trade");
    expect(fills.at(-1)?.seller).toMatchObject({
      account: "long",
      liquidation: true,
    });
  });

  it("deleverages when the vault cannot carry the position", () => {
    const w = isolatedLong(0);
    w.mark(47_800);
    expect(sizeOf(w.exchange, "vault")).toBe(fixed(0));
    expect(sizeOf(w.exchange, "long")).toBe(fixed(0));
    expect(sizeOf(w.exchange, "short")).toBe(fixed(0));
  });

  it("lets the vault pay what a gap leaves unpaid and keeps the shared balance out of it", () => {
    const w = isolatedLong();
    // Halted through the fall, so the mark before the last is underwater too.
    w.exchange.halt("BTC", "test");
    w.mark(46_000);
    w.exchange.resume("BTC");
    w.mark(45_000);
    // Closed at 46000: 2500 - 4000 = -1500, and the vault pays it.
    expect(balanceOf(w, "long")).toBe(fixed("2477.5"));
    expect(w.exchange.insuranceFund).toBe(fixed(998_500));
  });

  it("sends a fifth of a large position first and the rest within the cooldown", () => {
    const w = world();
    w.join("long", 10_000);
    w.join("short", 10_000_000);
    w.join("bidder", 10_000_000);
    trade(w, "long", "short", 4, 50_000);
    // Balance 9910. At 48100 equity is 2310 and maintenance 2405.
    w.order("bidder", "buy", 10, 48_000);
    w.mark(48_100);
    expect(sizeOf(w.exchange, "long")).toBe(fixed("3.2"));
    // 9910 - 0.8 * 2000 - 17.28 = 8292.72. At 47900: 8292.72 - 6720 = 1572.72
    // against a maintenance of 1916.
    w.clock.set(w.clock.now() + 29_999);
    w.mark(47_900);
    expect(sizeOf(w.exchange, "long")).toBe(fixed(0));
  });

  it("cancels the open orders of the account and nobody else's", () => {
    const w = isolatedLong();
    const own = w.order("long", "buy", 0.01, 40_000);
    const other = w.order("bidder", "buy", 0.01, 40_000);
    w.mark(47_800);
    expect(w.exchange.order("long", own.request.clientId)).toMatchObject({
      status: "cancelled",
      cancelReason: "liquidated",
    });
    expect(w.exchange.order("bidder", other.request.clientId)?.status).toBe(
      "open",
    );
  });

  it("lets a gain on one cross position carry the loss on another", () => {
    const eth = perpMarket("ETH", { sizeDecimals: 4, maxLeverage: 25 });
    const w = world({ markets: [BTC, eth] });
    w.mark(2000, "ETH");
    w.join("a", 5000);
    w.join("b", 1_000_000);
    trade(w, "a", "b", 1, 50_000);
    w.order("b", "buy", 25, 2000, { symbol: "ETH" });
    w.order("a", "sell", 25, 2000, { symbol: "ETH", tif: "ioc" });
    // Down 4% on one and down 4% on the other: the two cancel out.
    w.mark(1920, "ETH");
    w.mark(48_000);
    expect(w.exchange.account("a").positions).toHaveLength(2);
    // 5000 - 22.5 - 22.5 of fees, -2000 and +2000 of unrealized result.
    expect(toNumber(w.exchange.account("a").equity)).toBe(4955);
  });
});
