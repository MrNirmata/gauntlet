import { VirtualClock } from "../../src/base/clock.ts";
import { isGauntletError } from "../../src/base/errors.ts";
import { type Fixed, fixed, fromFloat } from "../../src/base/fixed.ts";
import type { Prng } from "../../src/base/prng.ts";
import type { Side } from "../../src/market/types.ts";
import { type ExchangeEvent, encodeEvent } from "../../src/venue/events.ts";
import { Exchange } from "../../src/venue/exchange.ts";
import type { Audit } from "../../src/venue/ledger.ts";
import { Replica } from "../../src/venue/replica.ts";
import {
  type MarketSpec,
  perpMarket,
  roundPrice,
} from "../../src/venue/rules.ts";
import type { OrderRequest } from "../../src/venue/types.ts";

// Small tiers and high leverage, so that random trading reaches every tier
// and every stage of a liquidation.
export const MARKETS: readonly MarketSpec[] = [
  perpMarket("AAA", {
    sizeDecimals: 3,
    maxLeverage: 50,
    tiers: [
      { above: fixed(0), maxLeverage: 50 },
      { above: fixed(30_000), maxLeverage: 20 },
      { above: fixed(120_000), maxLeverage: 5 },
    ],
    impactNotional: fixed(2000),
  }),
  perpMarket("BBB", { sizeDecimals: 0, maxLeverage: 10 }),
];
const START = [100, 2.5] as const;
export const TRADERS = ["ann", "bob", "cat", "dan", "eve"] as const;

export type Operation =
  | {
      readonly kind: "place";
      readonly who: string;
      readonly request: OrderRequest;
    }
  | {
      readonly kind: "modify";
      readonly who: string;
      readonly clientId: string;
      readonly price?: Fixed;
      readonly size?: Fixed;
    }
  | { readonly kind: "cancel"; readonly who: string; readonly clientId: string }
  | { readonly kind: "cancel-all"; readonly who: string }
  | { readonly kind: "deposit"; readonly who: string; readonly amount: Fixed }
  | { readonly kind: "withdraw"; readonly who: string; readonly amount: Fixed }
  | {
      readonly kind: "margin";
      readonly who: string;
      readonly symbol: string;
      readonly amount: Fixed;
    }
  | {
      readonly kind: "leverage";
      readonly who: string;
      readonly symbol: string;
      readonly leverage: number;
    }
  | {
      readonly kind: "isolated";
      readonly who: string;
      readonly symbol: string;
      readonly isolated: boolean;
    }
  | {
      readonly kind: "schedule";
      readonly who: string;
      readonly afterMs: number;
    }
  | { readonly kind: "oracle"; readonly symbol: string; readonly price: Fixed }
  | { readonly kind: "halt"; readonly symbol: string }
  | { readonly kind: "resume"; readonly symbol: string }
  | { readonly kind: "wait"; readonly ms: number };

export function randomOperations(prng: Prng, count: number): Operation[] {
  const prices: number[] = [...START];
  const operations: Operation[] = [];
  for (let index = 0; index < count; index += 1) {
    const who = prng.pick(TRADERS);
    const market = prng.chance(0.7) ? 0 : 1;
    const { instrument } = MARKETS[market] as MarketSpec;
    const { symbol } = instrument;
    const price = prices[market] as number;
    const near = (spread: number): Fixed =>
      roundPrice(
        instrument,
        fromFloat(price * (1 + prng.normal(0, spread)), "floor"),
        "floor",
      );
    const size = (): Fixed =>
      market === 0
        ? fixed((1 + prng.int(prng.chance(0.1) ? 900_000 : 60_000)) / 1000)
        : fixed(1 + prng.int(prng.chance(0.1) ? 90_000 : 9000));
    const clientId = (): string => `c${Math.max(0, index - 1 - prng.int(60))}`;
    const roll = prng.next();
    if (roll < 0.55) {
      const side: Side = prng.chance(0.5) ? "buy" : "sell";
      const trigger = prng.chance(0.12)
        ? {
            trigger: {
              price: near(0.02),
              kind: prng.chance(0.5) ? "stop" : "take-profit",
            } as const,
          }
        : {};
      operations.push({
        kind: "place",
        who,
        request: {
          clientId: `c${index}`,
          symbol,
          side,
          size: size(),
          price: near(prng.chance(0.1) ? 0.3 : 0.01),
          tif: prng.pick(["gtc", "gtc", "gtc", "ioc", "post-only"]),
          reduceOnly: prng.chance(0.2),
          ...trigger,
        },
      });
    } else if (roll < 0.62) {
      operations.push({
        kind: "modify",
        who,
        clientId: clientId(),
        ...(prng.chance(0.6) ? { price: near(0.01) } : {}),
        ...(prng.chance(0.6) ? { size: size() } : {}),
      });
    } else if (roll < 0.68) {
      operations.push({ kind: "cancel", who, clientId: clientId() });
    } else if (roll < 0.69) {
      operations.push({ kind: "cancel-all", who });
    } else if (roll < 0.71) {
      operations.push({
        kind: "deposit",
        who,
        amount: BigInt(1 + prng.int(1_000_000_000)) as Fixed,
      });
    } else if (roll < 0.73) {
      operations.push({
        kind: "withdraw",
        who,
        amount: BigInt(1 + prng.int(4_000_000_000)) as Fixed,
      });
    } else if (roll < 0.76) {
      operations.push({
        kind: "margin",
        who,
        symbol,
        amount: BigInt(prng.int(4_000_000_000) - 2_000_000_000) as Fixed,
      });
    } else if (roll < 0.79) {
      operations.push({
        kind: "leverage",
        who,
        symbol,
        leverage: 1 + prng.int(instrument.maxLeverage),
      });
    } else if (roll < 0.81) {
      operations.push({
        kind: "isolated",
        who,
        symbol,
        isolated: prng.chance(0.6),
      });
    } else if (roll < 0.82) {
      operations.push({
        kind: "schedule",
        who,
        afterMs: 5000 + prng.int(60_000),
      });
    } else if (roll < 0.93) {
      const jump = prng.chance(0.08) ? 0.15 : 0.01;
      const start = START[market] as number;
      // Pulled back to where it started, so that a long run does not end in a
      // market that is worth nothing.
      const next =
        price * Math.exp(prng.normal(0, jump)) * (start / price) ** 0.02;
      prices[market] = next;
      operations.push({ kind: "oracle", symbol, price: fromFloat(next) });
    } else if (roll < 0.933) {
      operations.push({ kind: "halt", symbol });
    } else if (roll < 0.94) {
      operations.push({ kind: "resume", symbol });
    } else {
      operations.push({
        kind: "wait",
        ms: prng.chance(0.03) ? 86_400_000 : 1 + prng.int(600_000),
      });
    }
  }
  return operations;
}

export type Run = {
  readonly exchange: Exchange;
  readonly replica: Replica;
  readonly lines: readonly string[];
  // How often each kind of event and each reject and cancel reason came up.
  readonly seen: ReadonlyMap<string, number>;
  readonly failure?: string;
};

function problemWith(audit: Audit): string | undefined {
  if (audit.difference !== 0n) return `money off by ${audit.difference}`;
  const open = audit.netPositions.findIndex((net) => net !== 0n);
  return open === -1 ? undefined : `positions of market ${open} do not cancel`;
}

// Between two commands nobody holds a position that the vault should have
// taken. A halted market is the exception: its liquidations wait.
function shortAccount(exchange: Exchange): string | undefined {
  for (const who of TRADERS) {
    const { equity, maintenanceMargin } = exchange.account(who);
    if (3n * equity < 2n * maintenanceMargin) {
      return `${who} has ${equity} behind ${maintenanceMargin}`;
    }
  }
  return undefined;
}

// Runs the operations and checks both invariants after every single event,
// on the state that a replica has built from the events so far.
export function run(
  operations: readonly Operation[],
  options: {
    readonly insuranceFund?: Fixed;
    // Changes an event on its way to the replica.
    readonly tamper?: (event: ExchangeEvent) => ExchangeEvent;
  } = {},
): Run {
  const clock = new VirtualClock(1_700_000_000_000);
  const replica = new Replica(MARKETS);
  const lines: string[] = [];
  const seen = new Map<string, number>();
  let failure: string | undefined;
  const count = (key: string): void => {
    seen.set(key, (seen.get(key) ?? 0) + 1);
  };
  const exchange = new Exchange({
    clock,
    markets: MARKETS,
    pricing: "internal",
    insuranceFund: options.insuranceFund ?? fixed(500),
    onEvent: (event) => {
      lines.push(encodeEvent(event));
      count(event.type);
      if (event.type === "trade") count(`trade:${event.kind}`);
      if (event.type === "sweep") count(`sweep:${event.reason}`);
      if (event.type === "order") {
        const { reject, cancelReason } = event.order;
        if (reject) count(`reject:${reject}`);
        if (cancelReason) count(`cancel:${cancelReason}`);
      }
      if (failure !== undefined) return;
      try {
        replica.apply(options.tamper ? options.tamper(event) : event);
        const problem = problemWith(replica.audit());
        if (problem) failure = `after event ${event.seq}: ${problem}`;
      } catch (error) {
        failure = `event ${event.seq}: ${String(error)}`;
      }
    },
  });
  for (const who of TRADERS) {
    exchange.openAccount(who);
    exchange.deposit(who, fixed(2000));
  }
  for (const [index, market] of MARKETS.entries()) {
    exchange.pushOracle(
      market.instrument.symbol,
      fixed(START[index] as number),
    );
  }
  for (const [index, operation] of operations.entries()) {
    try {
      perform(exchange, clock, operation);
    } catch (error) {
      if (!isGauntletError(error) || error.code === "internal") {
        failure ??= `operation ${index}: ${String(error)}`;
      }
    }
    const problem =
      problemWith(exchange.audit()) ??
      (seen.has("halt") ? undefined : shortAccount(exchange));
    if (problem) failure ??= `operation ${index}: ${problem}`;
    if (failure !== undefined) break;
  }
  return {
    exchange,
    replica,
    lines,
    seen,
    ...(failure === undefined ? {} : { failure }),
  };
}

function perform(
  exchange: Exchange,
  clock: VirtualClock,
  operation: Operation,
): void {
  switch (operation.kind) {
    case "place":
      exchange.place(operation.who, operation.request);
      return;
    case "modify":
      exchange.modify(operation.who, operation.clientId, {
        ...(operation.price === undefined ? {} : { price: operation.price }),
        ...(operation.size === undefined ? {} : { size: operation.size }),
      });
      return;
    case "cancel":
      exchange.cancel(operation.who, operation.clientId);
      return;
    case "cancel-all":
      exchange.cancelAll(operation.who);
      return;
    case "deposit":
      exchange.deposit(operation.who, operation.amount);
      return;
    case "withdraw":
      exchange.withdraw(operation.who, operation.amount);
      return;
    case "margin":
      exchange.transferMargin(
        operation.who,
        operation.symbol,
        operation.amount,
      );
      return;
    case "leverage":
      exchange.setLeverage(operation.who, operation.symbol, operation.leverage);
      return;
    case "isolated":
      exchange.setIsolated(operation.who, operation.symbol, operation.isolated);
      return;
    case "schedule":
      exchange.scheduleCancel(operation.who, clock.now() + operation.afterMs);
      return;
    case "oracle":
      exchange.pushOracle(operation.symbol, operation.price);
      return;
    case "halt":
      exchange.halt(operation.symbol, "test");
      return;
    case "resume":
      exchange.resume(operation.symbol);
      return;
    case "wait":
      clock.set(clock.now() + operation.ms);
      exchange.advance();
      return;
  }
}

// Delta debugging: drops ever smaller runs of items while the rest still
// fails. No single item can be left out of what it returns.
export function shrink<T>(
  items: readonly T[],
  fails: (items: readonly T[]) => boolean,
): readonly T[] {
  let current = items;
  let width = Math.max(1, current.length >> 1);
  for (;;) {
    let removed = false;
    for (let start = 0; start < current.length; ) {
      const rest = [
        ...current.slice(0, start),
        ...current.slice(start + width),
      ];
      if (rest.length < current.length && fails(rest)) {
        current = rest;
        removed = true;
      } else {
        start += width;
      }
    }
    if (width === 1 && !removed) return current;
    if (!removed || width > current.length) width = Math.max(1, width >> 1);
  }
}

export function describeOperations(operations: readonly Operation[]): string {
  return operations
    .map((operation) =>
      JSON.stringify(operation, (_, value: unknown) =>
        typeof value === "bigint" ? `${value}n` : value,
      ),
    )
    .join("\n");
}
