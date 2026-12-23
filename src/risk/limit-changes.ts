import { GauntletError } from "../base/errors.ts";
import {
  checkConfig,
  configDigest,
  frozenConfig,
  type RiskConfig,
  type RiskSettings,
} from "./config.ts";
import { requirePerson, requireSecondPerson } from "./person.ts";
import type { RiskLimits } from "./types.ts";

type Tighter = "lower" | "higher";

const LIMITS: Readonly<Record<keyof RiskLimits, Tighter>> = {
  maxOrderNotional: "lower",
  maxPositionNotional: "lower",
  maxGrossExposure: "lower",
  maxNetExposure: "lower",
  maxLeverage: "lower",
  maxConcentration: "lower",
  maxOpenOrders: "lower",
  maxOrdersPerMinute: "lower",
  priceCollar: "lower",
  maxParticipation: "lower",
  maxDailyLoss: "lower",
  maxDrawdown: "lower",
  maxVar: "lower",
  minLiquidationDistance: "higher",
  maxMarketAgeMs: "lower",
  maxAccountAgeMs: "lower",
};

type Ordered = Exclude<keyof RiskSettings, "flattenOnKill" | "ewmaDecay">;

// The two that are left out have no tighter side, and neither has the table
// of scenarios. Any change to them waits like a looser limit.
const SETTINGS: Readonly<Record<Ordered, Tighter>> = {
  concentrationFloor: "lower",
  feeRate: "higher",
  staleKillMs: "lower",
  maxVenueErrors: "lower",
  venueErrorWindowMs: "higher",
  reconcileGraceMs: "lower",
  flattenSlippage: "lower",
  venueTimeoutMs: "lower",
  orderSettleMs: "higher",
  minReturns: "higher",
  maxHistoryAgeMs: "lower",
  assumedMove: "higher",
  looseningDelayMs: "higher",
};

export type LimitDifference = {
  readonly tighter: readonly string[];
  readonly looser: readonly string[];
};

function isTighter(
  value: bigint | number,
  than: bigint | number,
  side: Tighter,
): boolean {
  return side === "lower" ? value < than : value > than;
}

function split<K extends string>(
  sides: Readonly<Record<K, Tighter>>,
  active: Readonly<Record<K, bigint | number>>,
  proposed: Readonly<Record<K, bigint | number>>,
): { readonly tighter: K[]; readonly looser: K[] } {
  const tighter: K[] = [];
  const looser: K[] = [];
  for (const key of Object.keys(sides) as K[]) {
    if (proposed[key] === active[key]) continue;
    const list = isTighter(proposed[key], active[key], sides[key])
      ? tighter
      : looser;
    list.push(key);
  }
  return { tighter, looser };
}

export function compareConfigs(
  active: RiskConfig,
  proposed: RiskConfig,
): LimitDifference {
  const limits = split(LIMITS, active.limits, proposed.limits);
  const settings = split(SETTINGS, active.settings, proposed.settings);
  const looser = [...limits.looser, ...settings.looser] as string[];
  for (const key of ["flattenOnKill", "ewmaDecay"] as const) {
    if (active.settings[key] !== proposed.settings[key]) looser.push(key);
  }
  const scenarios = (config: RiskConfig): string =>
    configDigest({ ...active, scenarios: config.scenarios });
  if (scenarios(active) !== scenarios(proposed)) looser.push("scenarios");
  return { tighter: [...limits.tighter, ...settings.tighter], looser };
}

// The active configuration with every field that the proposal makes tighter.
// Taking the tighter side of two consistent configurations gives a
// consistent one, because each rule compares two fields that tighten the
// same way or apart.
export function tightenedBy(
  active: RiskConfig,
  proposed: RiskConfig,
): RiskConfig {
  const take = <T extends object, K extends keyof T & string>(
    group: T,
    other: T,
    keys: readonly K[],
  ): T => {
    const result = { ...group };
    for (const key of keys) result[key] = other[key];
    return result;
  };
  return {
    limits: take(
      active.limits,
      proposed.limits,
      split(LIMITS, active.limits, proposed.limits).tighter,
    ),
    settings: take(
      active.settings,
      proposed.settings,
      split(SETTINGS, active.settings, proposed.settings).tighter,
    ),
    scenarios: active.scenarios,
  };
}

export type LimitEvent =
  // From here on these are the limits. Whatever waited is off the table.
  | {
      readonly type: "limits-active";
      readonly config: RiskConfig;
      readonly digest: string;
      readonly by: string;
      readonly reason: string;
    }
  | {
      readonly type: "limits-proposed";
      readonly config: RiskConfig;
      readonly digest: string;
      readonly by: string;
      readonly due: number;
      readonly looser: readonly string[];
    };

export type PendingLimits = Omit<
  Extract<LimitEvent, { type: "limits-proposed" }>,
  "type"
>;

export type LimitState = {
  readonly active: RiskConfig;
  readonly digest: string;
  readonly pending?: PendingLimits;
};

export function applyLimitEvent(
  state: LimitState | undefined,
  event: LimitEvent,
): LimitState {
  if (event.type === "limits-active") {
    return { active: frozenConfig(event.config), digest: event.digest };
  }
  if (state === undefined) {
    throw new GauntletError("corrupt", "limits proposed before there were any");
  }
  const { type: _, ...pending } = event;
  return {
    active: state.active,
    digest: state.digest,
    pending: { ...pending, config: frozenConfig(event.config) },
  };
}

export function firstLimits(config: RiskConfig, by: string): LimitEvent {
  checkConfig(config);
  return activate(config, requirePerson(by), "the first limits");
}

// What is tighter holds from now on. What is looser waits. There is one
// proposal at a time, and any new one replaces it: a tightening that left an
// older loosening in place would be undone by it an hour later.
export function proposeLimits(
  state: LimitState,
  config: RiskConfig,
  by: string,
  now: number,
): readonly LimitEvent[] {
  checkConfig(config);
  requirePerson(by);
  const digest = configDigest(config);
  if (digest === state.digest) {
    return state.pending === undefined
      ? []
      : [activate(config, by, "the proposal was withdrawn")];
  }
  if (digest === state.pending?.digest) return [];
  const { tighter, looser } = compareConfigs(state.active, config);
  if (looser.length === 0) return [activate(config, by, "tighter")];
  const events: LimitEvent[] = [];
  if (tighter.length > 0) {
    events.push(
      activate(
        tightenedBy(state.active, config),
        by,
        "the tighter part of a proposal",
      ),
    );
  }
  events.push({
    type: "limits-proposed",
    config,
    digest,
    by,
    due: now + state.active.settings.looseningDelayMs,
    looser,
  });
  return events;
}

export function approveLimits(
  state: LimitState,
  digest: string,
  by: string,
): LimitEvent {
  const { pending } = state;
  if (pending === undefined || pending.digest !== digest) {
    throw new GauntletError(
      "not-found",
      "no limits with this digest are waiting for approval",
    );
  }
  requireSecondPerson(by, pending.by);
  return activate(pending.config, by, `proposed by ${pending.by}, approved`);
}

export function dueLimits(
  state: LimitState,
  now: number,
): LimitEvent | undefined {
  const { pending } = state;
  if (pending === undefined || now < pending.due) return undefined;
  return activate(pending.config, pending.by, "the delay is over");
}

function activate(config: RiskConfig, by: string, reason: string): LimitEvent {
  return {
    type: "limits-active",
    config,
    digest: configDigest(config),
    by,
    reason,
  };
}
