import { VirtualClock } from "../../src/base/clock.ts";
import { fixed } from "../../src/base/fixed.ts";
import { digest } from "../../src/base/json.ts";
import { type DeskEvent, decodeDeskEvent } from "../../src/desk/events.ts";
import {
  type ReplayOptions,
  type ReplayResult,
  replayDesk,
  replayStart,
} from "../../src/desk/replay.ts";
import type { DeskConfig, Expectation } from "../../src/desk/types.ts";
import { type Journal, memoryJournal } from "../../src/journal/index.ts";
import {
  type Dataset,
  HOUR_MS,
  type Process,
  synthesize,
} from "../../src/market/index.ts";
import type {
  CostModel,
  EvidenceBundle,
  StrategySource,
} from "../../src/research/index.ts";
import type { RiskConfig, RiskLimits } from "../../src/risk/index.ts";

export const COSTS: CostModel = {
  takerFee: 0.00045,
  makerFee: 0.00015,
  halfSpread: 0.0002,
  impact: 0.01,
  funding: true,
};
export const EXPECTATION: Expectation = { costs: COSTS, returnPerBar: 0 };

export function market(
  options: {
    readonly seed?: number;
    readonly bars?: number;
    readonly symbols?: readonly string[];
    // Sharpe ratio of holding the sign of the last day. No edge when absent.
    readonly trend?: number;
  } = {},
): Dataset {
  const { trend } = options;
  const noise: Process = {
    kind: "noise",
    volatility: 0.8,
    alpha: 0.05,
    beta: 0.9,
    degrees: 5,
  };
  return synthesize({
    process:
      trend === undefined
        ? noise
        : { kind: "momentum", volatility: 0.8, lookback: 24, sharpe: trend },
    seed: options.seed ?? 1,
    symbols: options.symbols ?? ["AAA", "BBB", "CCC"],
    bars: options.bars ?? 300,
    intervalMs: HOUR_MS,
    correlation: 0.4,
  }).dataset;
}

export function deskConfig(
  changes: {
    readonly [K in keyof DeskConfig]?: DeskConfig[K] extends string
      ? DeskConfig[K]
      : Partial<DeskConfig[K]>;
  } = {},
): DeskConfig {
  return {
    name: changes.name ?? "test",
    dataset: changes.dataset ?? "0".repeat(64),
    strategy: {
      name: "ts-momentum",
      params: { lookback: 24, volatilityWindow: 72, every: 4, target: 0.004 },
      firstBar: 71,
      ...changes.strategy,
    },
    execution: {
      maxGross: 0.3,
      band: 0.005,
      participation: 0.1,
      slippage: 0.003,
      maxTargetAgeMs: HOUR_MS / 2,
      retryMs: 10_000,
      ...changes.execution,
    },
    promotion: {
      maxEvidenceAgeMs: 90 * 24 * HOUR_MS,
      minShadowMs: 24 * HOUR_MS,
      minShadowBars: 20,
      maxDivergence: 0.002,
      ...changes.promotion,
    },
    demotion: {
      level: 0.99,
      execution: { clip: 0.01, tolerance: 0.001 },
      result: { clip: 0.05, tolerance: 0.01 },
      ...changes.demotion,
    },
  };
}

// Wide enough that an order of these tests is refused only when the test
// makes a limit smaller.
export function limits(
  changes: Partial<RiskLimits> = {},
  settings: Partial<RiskConfig["settings"]> = {},
): RiskConfig {
  return {
    limits: {
      maxOrderNotional: fixed(20_000),
      maxPositionNotional: fixed(40_000),
      maxNetExposure: fixed(60_000),
      maxGrossExposure: fixed(80_000),
      maxLeverage: 2,
      maxConcentration: 1,
      maxOpenOrders: 20,
      maxOrdersPerMinute: 1000,
      priceCollar: 0.05,
      maxParticipation: 0.5,
      maxDailyLoss: fixed(20_000),
      maxDrawdown: 0.5,
      maxVar: 0.5,
      minLiquidationDistance: 0.05,
      maxMarketAgeMs: 5000,
      maxAccountAgeMs: 5000,
      ...changes,
    },
    settings: {
      concentrationFloor: fixed(80_000),
      feeRate: fixed("0.0005"),
      staleKillMs: 3 * HOUR_MS,
      maxVenueErrors: 50,
      venueErrorWindowMs: 60_000,
      reconcileGraceMs: 10_000,
      flattenOnKill: false,
      flattenSlippage: 0.02,
      venueTimeoutMs: 6000,
      orderSettleMs: 30_000,
      minReturns: 100,
      maxHistoryAgeMs: 48 * HOUR_MS,
      assumedMove: 0.25,
      ewmaDecay: 0.97,
      looseningDelayMs: 24 * HOUR_MS,
      ...settings,
    },
    scenarios: [{ name: "crash", shocks: { "*": -0.3 }, haircut: 0.01 }],
  };
}

export type Played = {
  readonly result: ReplayResult;
  readonly journal: Journal;
  readonly clock: VirtualClock;
};

export async function play(
  data: Dataset,
  changes: Partial<ReplayOptions> & { readonly source?: StrategySource } = {},
): Promise<Played> {
  const from = changes.from ?? 100;
  const clock = changes.clock ?? new VirtualClock(replayStart(data, from));
  const journal = changes.journal ?? memoryJournal({ clock, id: "replay" });
  const result = await replayDesk({
    data,
    instruments: data.instruments,
    config: deskConfig(),
    limits: limits(),
    by: "ann",
    seed: 1,
    capital: fixed(100_000),
    from,
    to: data.candles.get("AAA")?.length ?? 0,
    start: { stage: "paper", expectation: EXPECTATION },
    ...changes,
    clock,
    journal,
  });
  return { result, journal, clock };
}

export async function deskEvents<T extends DeskEvent["type"]>(
  journal: Journal,
  type: T,
  name = "test",
): Promise<Extract<DeskEvent, { readonly type: T }>[]> {
  const found: Extract<DeskEvent, { readonly type: T }>[] = [];
  for await (const record of journal.read({ stream: `desk:${name}` })) {
    const event = decodeDeskEvent(record);
    if (event.type === type) {
      found.push(event as Extract<DeskEvent, { readonly type: T }>);
    }
  }
  return found;
}

// A bundle that says it passed, sealed with its own digest. It is made up
// here and is no evidence of anything.
export function bundleFor(
  config: DeskConfig,
  createdAt: number,
  changes: Partial<EvidenceBundle> = {},
): EvidenceBundle {
  const body: Omit<EvidenceBundle, "digest"> = {
    id: "made-up",
    strategy: config.strategy.name,
    params: config.strategy.params,
    dataset: {
      name: "made-up",
      source: "test",
      symbols: ["AAA"],
      intervalMs: HOUR_MS,
      from: createdAt - 1000 * HOUR_MS,
      to: createdAt,
      rows: 1000,
      files: { "a.bin": "00" },
    },
    trials: 1,
    seed: 1,
    costs: COSTS,
    metrics: { returnPerYear: 0.1 },
    gates: [
      { gate: "one", passed: true, observed: 1, required: "1", why: "test" },
    ],
    passed: true,
    createdAt,
    ...changes,
  };
  return { ...body, digest: changes.digest ?? digest(body) };
}

export const BUNDLE_DATASET = digest({ "a.bin": "00" });
