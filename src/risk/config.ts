import { loadConfig } from "../base/config.ts";
import {
  configError,
  type Decoder,
  decoders,
  type Problem,
} from "../base/decode.ts";
import {
  div,
  type Fixed,
  fixed,
  formatFixed,
  fromFloat,
} from "../base/fixed.ts";
import { digest, type Json, type JsonObject } from "../base/json.ts";
import type { RiskLimits } from "./types.ts";

// The limits are the contract. The settings say how they are measured and
// what happens when one is reached. Both are in the file, in the digest, and
// under the same rule for changes.
export type RiskSettings = {
  // One position is always all of the exposure. Below this gross exposure the
  // share is taken of this amount.
  readonly concentrationFloor: Fixed;
  // Fee per unit of notional that every order is assumed to pay.
  readonly feeRate: Fixed;
  // Data older than this while there is exposure engages the kill switch.
  readonly staleKillMs: number;
  // This many failed venue calls inside the window engage it.
  readonly maxVenueErrors: number;
  readonly venueErrorWindowMs: number;
  // How long the books may differ before that engages it. A fill is often
  // heard after the account already shows it.
  readonly reconcileGraceMs: number;
  // Close the positions when the switch engages, not only the orders.
  readonly flattenOnKill: boolean;
  // Furthest from the mark a flatten order may be, as a fraction.
  readonly flattenSlippage: number;
  // When a venue call without an answer is given up.
  readonly venueTimeoutMs: number;
  // An order without an answer that the venue does not know this long after it
  // was sent is taken not to exist.
  readonly orderSettleMs: number;
  // Fewer returns than this are not a history.
  readonly minReturns: number;
  readonly maxHistoryAgeMs: number;
  // One-day loss assumed per unit of notional of a symbol without a history.
  readonly assumedMove: number;
  // Weight of yesterday in the moving variance, 0 to 1.
  readonly ewmaDecay: number;
  // How long a looser limit waits when nobody else approves it.
  readonly looseningDelayMs: number;
};

export type Scenario = {
  readonly name: string;
  // Move of each symbol as a fraction. "*" is every symbol that is not named.
  readonly shocks: Readonly<Record<string, number>>;
  // Cost of getting out, as a fraction of the notional after the move.
  readonly haircut: number;
};

export type RiskConfig = {
  readonly limits: RiskLimits;
  readonly settings: RiskSettings;
  readonly scenarios: readonly Scenario[];
};

const MAX_SCENARIOS = 100;
// As many failures as the gate remembers.
export const MAX_VENUE_ERRORS = 1000;
const DAY_MS = 86_400_000;

const {
  boolean,
  duration,
  integer,
  number,
  object,
  record,
  refine,
  string,
  array,
} = decoders;

const positive = refine(
  decoders.fixed,
  (value) => value > 0n,
  'a decimal above zero such as "0.25"',
);
const share = refine(
  number(),
  (value) => value > 0 && value <= 1,
  "a fraction above 0 and at most 1",
);
const part = refine(
  number(),
  (value) => value > 0 && value < 1,
  "a fraction between 0 and 1",
);
const count = integer({ min: 1, max: 1_000_000 });
const time = refine(
  duration,
  (value) => value >= 1 && value <= 365 * DAY_MS,
  'a duration from "1ms" to "365d"',
);

export const configDecoder: Decoder<RiskConfig> = object({
  limits: object({
    maxOrderNotional: positive,
    maxPositionNotional: positive,
    maxGrossExposure: positive,
    maxNetExposure: positive,
    maxLeverage: refine(
      number(),
      (value) => value > 0 && value <= 1000,
      "a number above 0 and at most 1000",
    ),
    maxConcentration: share,
    maxOpenOrders: count,
    maxOrdersPerMinute: count,
    priceCollar: part,
    maxParticipation: share,
    maxDailyLoss: positive,
    maxDrawdown: part,
    maxVar: share,
    minLiquidationDistance: part,
    maxMarketAgeMs: time,
    maxAccountAgeMs: time,
  }),
  settings: object({
    concentrationFloor: positive,
    feeRate: refine(
      decoders.fixed,
      (value) => value >= 0n && value < fixed("0.1"),
      'a decimal from "0" to below "0.1"',
    ),
    staleKillMs: time,
    maxVenueErrors: integer({ min: 1, max: MAX_VENUE_ERRORS }),
    venueErrorWindowMs: time,
    reconcileGraceMs: time,
    flattenOnKill: boolean,
    flattenSlippage: part,
    venueTimeoutMs: time,
    orderSettleMs: time,
    // A 99% quantile of fewer than a hundred values is their maximum.
    minReturns: integer({ min: 100, max: 100_000 }),
    maxHistoryAgeMs: time,
    assumedMove: share,
    ewmaDecay: refine(
      number(),
      (value) => value >= 0.5 && value < 1,
      "a number from 0.5 to below 1",
    ),
    looseningDelayMs: time,
  }),
  scenarios: array(
    object({
      name: string({ min: 1, max: 80 }),
      shocks: record(
        refine(
          number(),
          (value) => value > -1 && value <= 10,
          "a fraction above -1 and at most 10",
        ),
      ),
      haircut: refine(
        number(),
        (value) => value >= 0 && value < 1,
        "a fraction from 0 to below 1",
      ),
    }),
    { max: MAX_SCENARIOS },
  ),
});

// What no reader of one field can see. A limit that another one makes
// unreachable is a mistake in one of the two, and nobody can tell which.
export function inconsistencies(config: RiskConfig): readonly Problem[] {
  const { limits, settings } = config;
  const problems: Problem[] = [];
  const atMost = (
    lower: Fixed | number,
    upper: Fixed | number,
    path: string,
    other: string,
  ): void => {
    if (!(lower <= upper))
      problems.push({ path, message: `is above ${other}` });
  };
  const at = (key: keyof RiskLimits): string => `limits.${key}`;
  const set = (key: keyof RiskSettings): string => `settings.${key}`;
  atMost(
    limits.maxOrderNotional,
    limits.maxPositionNotional,
    at("maxOrderNotional"),
    at("maxPositionNotional"),
  );
  atMost(
    limits.maxPositionNotional,
    limits.maxNetExposure,
    at("maxPositionNotional"),
    at("maxNetExposure"),
  );
  atMost(
    limits.maxNetExposure,
    limits.maxGrossExposure,
    at("maxNetExposure"),
    at("maxGrossExposure"),
  );
  atMost(
    settings.concentrationFloor,
    limits.maxGrossExposure,
    set("concentrationFloor"),
    at("maxGrossExposure"),
  );
  atMost(
    settings.flattenSlippage,
    limits.priceCollar,
    set("flattenSlippage"),
    at("priceCollar"),
  );
  atMost(
    limits.maxMarketAgeMs,
    settings.staleKillMs,
    at("maxMarketAgeMs"),
    set("staleKillMs"),
  );
  atMost(
    limits.maxAccountAgeMs,
    settings.staleKillMs,
    at("maxAccountAgeMs"),
    set("staleKillMs"),
  );
  atMost(
    settings.venueTimeoutMs,
    settings.orderSettleMs,
    set("venueTimeoutMs"),
    set("orderSettleMs"),
  );
  // At the leverage limit a move of 1 / leverage takes all of the equity.
  if (limits.minLiquidationDistance * limits.maxLeverage >= 1) {
    problems.push({
      path: at("minLiquidationDistance"),
      message: `cannot be kept at ${at("maxLeverage")}`,
    });
  }
  const names = new Set<string>();
  for (const [index, { name }] of config.scenarios.entries()) {
    if (names.has(name)) {
      problems.push({
        path: `scenarios[${index}].name`,
        message: "is there twice",
      });
    }
    names.add(name);
  }
  return problems;
}

export function checkConfig(config: RiskConfig, what = "risk limits"): void {
  const problems = inconsistencies(config);
  if (problems.length > 0) throw configError(what, problems);
}

// Variables from the environment are refused. The digest would then be of a
// file that says something else on another machine.
export async function loadRiskConfig(path: string): Promise<RiskConfig> {
  const config = await loadConfig(path, configDecoder, { env: {} });
  checkConfig(config, path);
  return config;
}

const DURATIONS: ReadonlySet<string> = new Set<
  keyof RiskLimits | keyof RiskSettings
>([
  "maxMarketAgeMs",
  "maxAccountAgeMs",
  "staleKillMs",
  "venueErrorWindowMs",
  "reconcileGraceMs",
  "venueTimeoutMs",
  "orderSettleMs",
  "maxHistoryAgeMs",
  "looseningDelayMs",
]);

// In the form the file has, so that one decoder reads both.
export function encodeConfig(config: RiskConfig): JsonObject {
  const group = (values: RiskLimits | RiskSettings): JsonObject =>
    Object.fromEntries(
      Object.entries(values).map(([key, value]): [string, Json] => [
        key,
        typeof value === "bigint"
          ? formatFixed(value as Fixed)
          : DURATIONS.has(key)
            ? `${value}ms`
            : value,
      ]),
    );
  return {
    limits: group(config.limits),
    settings: group(config.settings),
    scenarios: config.scenarios.map((item) => ({
      name: item.name,
      shocks: { ...item.shocks },
      haircut: item.haircut,
    })),
  };
}

// A copy that nobody can change. The gate hands its limits to the caller to
// read, and must not hand it the means to raise them.
export function frozenConfig(config: RiskConfig): RiskConfig {
  return Object.freeze({
    limits: Object.freeze({ ...config.limits }),
    settings: Object.freeze({ ...config.settings }),
    scenarios: Object.freeze(
      config.scenarios.map((item) =>
        Object.freeze({ ...item, shocks: Object.freeze({ ...item.shocks }) }),
      ),
    ),
  });
}

export function configDigest(config: RiskConfig): string {
  return digest(encodeConfig(config));
}

// A limit that is a float, on the side that allows less.
export function floorOf(limit: number): Fixed {
  return fromFloat(limit, "floor");
}

export function ratio(part: Fixed, whole: Fixed): Fixed {
  return div(part, whole, "ceil");
}
