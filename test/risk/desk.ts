import { VirtualClock } from "../../src/base/clock.ts";
import { type Fixed, fixed, min } from "../../src/base/fixed.ts";
import { idSource } from "../../src/base/ids.ts";
import { Prng } from "../../src/base/prng.ts";
import { memoryJournal } from "../../src/journal/memory.ts";
import type { Journal, JournalRecord } from "../../src/journal/types.ts";
import type { RiskConfig, RiskSettings } from "../../src/risk/config.ts";
import {
  type Gate,
  openRiskGate,
  type RiskGateOptions,
} from "../../src/risk/gate.ts";
import type { RiskLimits } from "../../src/risk/types.ts";
import { Exchange } from "../../src/venue/exchange.ts";
import { BTC, ETH, SOL } from "../../src/venue/rules.ts";
import { SimVenue, type SimVenueOptions } from "../../src/venue/sim.ts";
import type { OrderRequest } from "../../src/venue/types.ts";

// 1 January 2025, 12:00 UTC.
export const START = 1_735_732_800_000;
export const DAY = 86_400_000;

// Limits for an account of 100,000 that no test order of 1,000 is near.
export function config(
  limits: Partial<RiskLimits> = {},
  settings: Partial<RiskSettings> = {},
): RiskConfig {
  const maxPositionNotional = limits.maxPositionNotional ?? fixed(20_000);
  return {
    limits: {
      maxOrderNotional: min(fixed(10_000), maxPositionNotional),
      maxPositionNotional,
      maxNetExposure: fixed(30_000),
      maxGrossExposure: fixed(40_000),
      maxLeverage: 2,
      maxConcentration: 1,
      maxOpenOrders: 20,
      maxOrdersPerMinute: 1000,
      priceCollar: 0.05,
      maxParticipation: 0.5,
      maxDailyLoss: fixed(5000),
      maxDrawdown: 0.1,
      maxVar: 0.2,
      minLiquidationDistance: 0.1,
      maxMarketAgeMs: 5000,
      maxAccountAgeMs: 5000,
      ...limits,
    },
    settings: {
      concentrationFloor: fixed(10_000),
      feeRate: fixed("0.0005"),
      staleKillMs: 60_000,
      maxVenueErrors: 5,
      venueErrorWindowMs: 60_000,
      reconcileGraceMs: 10_000,
      flattenOnKill: false,
      flattenSlippage: 0.02,
      venueTimeoutMs: 6000,
      orderSettleMs: 30_000,
      minReturns: 250,
      maxHistoryAgeMs: 2 * DAY,
      assumedMove: 0.25,
      ewmaDecay: 0.97,
      looseningDelayMs: DAY,
      ...settings,
    },
    scenarios: [{ name: "crash", shocks: { "*": -0.3 }, haircut: 0.01 }],
  };
}

const PRICES = { BTC: 50_000, ETH: 2500, SOL: 100 } as const;
export type Coin = keyof typeof PRICES;

export type Desk = {
  readonly clock: VirtualClock;
  readonly exchange: Exchange;
  readonly venue: SimVenue;
  readonly journal: Journal;
  readonly gate: Gate;
  // Moves the mark and the quotes of the market maker along with it.
  price(symbol: Coin, mark: number, depth?: number): void;
  order(changes?: Partial<OrderRequest>): OrderRequest;
  // Opens the gate again on the same journal, as after a crash. The old one is
  // left as it is, and hears nothing more.
  restart(options?: Partial<RiskGateOptions>): Promise<Gate>;
  records(type?: string): Promise<JournalRecord[]>;
};

export async function desk(
  options: {
    readonly config?: RiskConfig;
    readonly venue?: Partial<SimVenueOptions>;
    readonly gate?: Partial<RiskGateOptions>;
    readonly deposit?: number;
    readonly seed?: number;
    // The journal needs the clock and the exchange, which are made in here.
    readonly wrapJournal?: (clock: VirtualClock, exchange: Exchange) => Journal;
  } = {},
): Promise<Desk> {
  const clock = new VirtualClock(START);
  const prng = new Prng(options.seed ?? 1);
  const exchange = new Exchange({
    clock,
    markets: [BTC, ETH, SOL],
    pricing: "external",
    insuranceFund: fixed(10_000_000),
  });
  exchange.openAccount("maker");
  exchange.deposit("maker", fixed(1_000_000_000));
  exchange.openAccount("desk");
  exchange.deposit("desk", fixed(options.deposit ?? 100_000));
  let quotes = 0;
  const price: Desk["price"] = (symbol, mark, depth = 1_000_000) => {
    exchange.cancelAll("maker", symbol);
    exchange.pushMark(symbol, fixed(mark));
    for (const [side, factor] of [
      ["buy", 0.9998],
      ["sell", 1.0002],
    ] as const) {
      quotes += 1;
      exchange.place("maker", {
        clientId: `q${quotes}`,
        symbol,
        side,
        size: fixed((depth / mark).toFixed(2)),
        price: fixed((mark * factor).toPrecision(5)),
        tif: "gtc",
        reduceOnly: false,
      });
    }
  };
  for (const [symbol, mark] of Object.entries(PRICES)) {
    price(symbol as Coin, mark);
  }
  const venue = new SimVenue({
    exchange,
    account: "desk",
    clock,
    prng: prng.fork("venue"),
    ...options.venue,
  });
  const journal =
    options.wrapJournal?.(clock, exchange) ??
    options.gate?.journal ??
    memoryJournal({ clock });
  const base: RiskGateOptions = {
    venue,
    journal,
    clock,
    config: options.config ?? config(),
    by: "ann",
    ids: idSource(clock, prng.fork("ids")),
    ...options.gate,
  };
  let orders = 0;
  return {
    clock,
    exchange,
    venue,
    journal,
    gate: await pass(clock, openRiskGate(base), 10),
    price,
    order(changes = {}) {
      orders += 1;
      return {
        clientId: `o${orders}`,
        symbol: "BTC",
        side: "buy",
        size: fixed("0.02"),
        price: fixed(50_100),
        tif: "ioc",
        reduceOnly: false,
        ...changes,
      };
    },
    restart: (changes) =>
      pass(clock, openRiskGate({ ...base, ...changes }), 10),
    async records(type) {
      const records: JournalRecord[] = [];
      for await (const record of journal.read({ stream: "risk:main" })) {
        if (type === undefined || record.type === type) records.push(record);
      }
      return records;
    },
  };
}

// Lets time pass until the promise is settled, and gives its result.
export async function pass<T>(
  clock: VirtualClock,
  promise: Promise<T>,
  stepMs = 100,
  limitMs = 10 * 60_000,
): Promise<T> {
  let settled = false;
  const done = (): void => {
    settled = true;
  };
  promise.then(done, done);
  for (let waited = 0; !settled; waited += stepMs) {
    if (waited > limitMs) throw new Error("it takes too long");
    await clock.advance(waited === 0 ? 0 : stepMs);
  }
  return promise;
}

export function failed(decision: {
  readonly findings: readonly {
    readonly check: string;
    readonly ok: boolean;
  }[];
}): string[] {
  return decision.findings
    .filter((finding) => !finding.ok)
    .map((finding) => finding.check);
}

export function units(value: number | string): Fixed {
  return fixed(value);
}
