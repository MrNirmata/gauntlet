import { GauntletError } from "../base/errors.ts";
import {
  type Fixed,
  fixed,
  min,
  ONE,
  type Rounding,
  ZERO,
} from "../base/fixed.ts";
import type { Instrument } from "../market/types.ts";

// The numbers of the exchange, each from the page named in docs/venue.md.

export type MarginTier = {
  // The tier holds for a notional above this.
  readonly above: Fixed;
  readonly maxLeverage: number;
};

export type MarketSpec = {
  readonly instrument: Instrument;
  // Ascending. The first starts at zero.
  readonly tiers: readonly MarginTier[];
  // The size, in quote currency, whose average execution price is the impact
  // price of the funding premium.
  readonly impactNotional: Fixed;
};

export type FeeTier = {
  // Fourteen-day volume above which the tier holds.
  readonly above: Fixed;
  readonly taker: Fixed;
  readonly maker: Fixed;
};

export type RebateTier = {
  // Share of the maker volume of the whole exchange, 0 to 1.
  readonly share: number;
  readonly maker: Fixed;
};

export type FeeSchedule = {
  readonly tiers: readonly FeeTier[];
  readonly rebates: readonly RebateTier[];
};

export const HYPERLIQUID_FEES: FeeSchedule = {
  tiers: [
    { above: ZERO, taker: fixed("0.00045"), maker: fixed("0.00015") },
    {
      above: fixed(5_000_000),
      taker: fixed("0.0004"),
      maker: fixed("0.00012"),
    },
    {
      above: fixed(25_000_000),
      taker: fixed("0.00035"),
      maker: fixed("0.00008"),
    },
    {
      above: fixed(100_000_000),
      taker: fixed("0.0003"),
      maker: fixed("0.00004"),
    },
    { above: fixed(500_000_000), taker: fixed("0.00028"), maker: ZERO },
    { above: fixed(2_000_000_000), taker: fixed("0.00026"), maker: ZERO },
    { above: fixed(7_000_000_000), taker: fixed("0.00024"), maker: ZERO },
  ],
  rebates: [
    { share: 0.005, maker: fixed("-0.00001") },
    { share: 0.015, maker: fixed("-0.00002") },
    { share: 0.03, maker: fixed("-0.00003") },
  ],
};

export const PRICE_DECIMALS = 6;
const SIGNIFICANT_FIGURES = 5;
const HOUR_MS = 3_600_000;

export function perpMarket(
  symbol: string,
  options: {
    readonly sizeDecimals: number;
    readonly maxLeverage: number;
    readonly tiers?: readonly MarginTier[];
    readonly impactNotional?: Fixed;
    readonly minNotional?: Fixed;
  },
): MarketSpec {
  return {
    instrument: {
      symbol,
      kind: "perp",
      sizeDecimals: options.sizeDecimals,
      maxLeverage: options.maxLeverage,
      fundingIntervalMs: HOUR_MS,
      minNotional: options.minNotional ?? fixed(10),
    },
    tiers: options.tiers ?? [{ above: ZERO, maxLeverage: options.maxLeverage }],
    impactNotional: options.impactNotional ?? fixed(6000),
  };
}

export const BTC: MarketSpec = perpMarket("BTC", {
  sizeDecimals: 5,
  maxLeverage: 40,
  tiers: [
    { above: ZERO, maxLeverage: 40 },
    { above: fixed(150_000_000), maxLeverage: 20 },
  ],
  impactNotional: fixed(20_000),
});

export const ETH: MarketSpec = perpMarket("ETH", {
  sizeDecimals: 4,
  maxLeverage: 25,
  tiers: [
    { above: ZERO, maxLeverage: 25 },
    { above: fixed(100_000_000), maxLeverage: 15 },
  ],
  impactNotional: fixed(20_000),
});

export const SOL: MarketSpec = perpMarket("SOL", {
  sizeDecimals: 2,
  maxLeverage: 20,
  tiers: [
    { above: ZERO, maxLeverage: 20 },
    { above: fixed(70_000_000), maxLeverage: 10 },
  ],
});

export function checkMarkets(markets: readonly MarketSpec[]): void {
  if (markets.length === 0) {
    throw new GauntletError("invalid-config", "an exchange needs a market");
  }
  const symbols = new Set<string>();
  for (const market of markets) {
    checkMarket(market);
    const { symbol } = market.instrument;
    if (symbols.has(symbol)) {
      throw new GauntletError(
        "invalid-config",
        `market ${symbol} is listed twice`,
      );
    }
    symbols.add(symbol);
  }
}

function checkMarket(spec: MarketSpec): void {
  const { instrument, tiers } = spec;
  const bad = (reason: string): never => {
    throw new GauntletError(
      "invalid-config",
      `market ${instrument.symbol}: ${reason}`,
    );
  };
  const { sizeDecimals, maxLeverage } = instrument;
  if (instrument.symbol.length === 0) bad("empty symbol");
  // Size and price together have at most six decimals, so that a notional is
  // exact in units of 1e-8 and a trade never rounds.
  if (
    !Number.isInteger(sizeDecimals) ||
    sizeDecimals < 0 ||
    sizeDecimals > PRICE_DECIMALS
  ) {
    bad(`sizeDecimals ${sizeDecimals} is not in 0..${PRICE_DECIMALS}`);
  }
  if (!(instrument.fundingIntervalMs > 0)) bad("no funding interval");
  if (instrument.minNotional < 0n || spec.impactNotional <= 0n) {
    bad("a notional is out of range");
  }
  if (tiers[0]?.above !== 0n || tiers[0].maxLeverage !== maxLeverage) {
    bad("the first tier starts at zero with the leverage of the instrument");
  }
  for (const [index, tier] of tiers.entries()) {
    if (!Number.isInteger(tier.maxLeverage) || tier.maxLeverage < 1) {
      bad(`leverage ${tier.maxLeverage} is not a positive integer`);
    }
    const before = tiers[index - 1];
    if (
      before &&
      (tier.above <= before.above || tier.maxLeverage >= before.maxLeverage)
    ) {
      bad("tiers go up in notional and down in leverage");
    }
  }
}

export function lotSize(instrument: Instrument): Fixed {
  return (10n ** BigInt(8 - instrument.sizeDecimals)) as Fixed;
}

// The finest price of the instrument. A mark price is a multiple of it but
// may have more than five significant figures.
export function finestTick(instrument: Instrument): Fixed {
  return (10n ** BigInt(8 - PRICE_DECIMALS + instrument.sizeDecimals)) as Fixed;
}

// The tick at a price: five significant figures, never finer than the
// decimals of the instrument, never coarser than 1.
export function tickAt(instrument: Instrument, price: Fixed): Fixed {
  const digits = price.toString().length;
  const significant = 10n ** BigInt(Math.max(0, digits - SIGNIFICANT_FIGURES));
  const finest = finestTick(instrument);
  return (
    significant <= finest ? finest : min(significant as Fixed, ONE)
  ) as Fixed;
}

export function isPrice(instrument: Instrument, price: Fixed): boolean {
  return price > 0n && price % tickAt(instrument, price) === 0n;
}

export function isSize(instrument: Instrument, size: Fixed): boolean {
  return size > 0n && size % lotSize(instrument) === 0n;
}

// The nearest valid price on the given side. Zero when there is none.
export function roundPrice(
  instrument: Instrument,
  price: Fixed,
  rounding: Extract<Rounding, "floor" | "ceil">,
): Fixed {
  if (price <= 0n) return ZERO;
  const tick = tickAt(instrument, price);
  const below = price - (price % tick);
  return (
    rounding === "ceil" && below !== price ? below + tick : below
  ) as Fixed;
}

export function roundSize(instrument: Instrument, size: Fixed): Fixed {
  return (size - (size % lotSize(instrument))) as Fixed;
}
