import type { Clock } from "../base/clock.ts";
import { GauntletError } from "../base/errors.ts";
import type { IdSource } from "../base/ids.ts";
import type { MetricRegistry } from "../base/metrics.ts";
import type { Journal } from "../journal/index.ts";
import { DAY_MS } from "../market/index.ts";
import type { StrategySource } from "../research/index.ts";
import {
  callerGate,
  type Gate,
  openRiskGate,
  type RiskConfig,
  returnPanel,
  riskStream,
} from "../risk/index.ts";
import { PaperVenue, SimVenue } from "../venue/index.ts";
import { type Desk, type DeskOptions, openDesk } from "./desk.ts";
import type { BarHistory } from "./history.ts";
import type { DeskConfig, MarketReader, Mode } from "./types.ts";

// Returns the gate estimates its value at risk from.
const PANEL_ROWS = 1000;

// The type says simulated, and a type is a claim of the caller. This looks at
// what the object is: one of the two classes, not something derived from them
// that overrides where an order goes.
export function requirePaper(venue: unknown): SimVenue {
  const prototype: unknown =
    typeof venue === "object" && venue !== null
      ? Object.getPrototypeOf(venue)
      : undefined;
  if (prototype === SimVenue.prototype || prototype === PaperVenue.prototype) {
    return venue as SimVenue;
  }
  throw new GauntletError(
    "denied",
    "the desk trades on SimVenue and PaperVenue and on nothing else",
  );
}

export function readerOf(venue: SimVenue): MarketReader {
  return Object.freeze({
    name: venue.name,
    instruments: () => venue.instruments(),
    book: (symbol: string) => venue.book(symbol),
    markPrice: (symbol: string) => venue.markPrice(symbol),
    account: () => venue.account(),
  });
}

export type GateOptions = {
  readonly venue: SimVenue;
  readonly journal: Journal;
  readonly clock: Clock;
  readonly limits: RiskConfig;
  readonly name: string;
  readonly by: string;
  readonly ids?: IdSource;
  readonly metrics?: MetricRegistry;
};

export function openGate(options: GateOptions): Promise<Gate> {
  const { journal, clock, limits, name, by, ids, metrics } = options;
  return openRiskGate({
    venue: requirePaper(options.venue),
    journal,
    clock,
    config: limits,
    name,
    by,
    ...(ids === undefined ? {} : { ids }),
    ...(metrics === undefined ? {} : { metrics }),
  });
}

export type SessionOptions = Omit<GateOptions, "name"> & {
  readonly config: DeskConfig;
  readonly history: BarHistory;
  readonly mode: Mode;
  readonly source?: StrategySource;
  readonly start?: NonNullable<DeskOptions["start"]>;
};

// Keeps the returns that the gate estimates its value at risk from up to
// date, once a day of the history.
export class ReturnsFeed {
  readonly #gate: Gate;
  readonly #history: BarHistory;
  readonly #minReturns: number;
  #end = Number.NEGATIVE_INFINITY;

  constructor(gate: Gate, history: BarHistory, limits: RiskConfig) {
    this.#gate = gate;
    this.#history = history;
    this.#minReturns = limits.settings.minReturns;
  }

  async refresh(): Promise<void> {
    const { end, data } = this.#history;
    if (end - this.#end < DAY_MS) return;
    const series = [...data.candles.values()];
    const minReturns = this.#minReturns;
    if (series.every((item) => item.length <= minReturns)) return;
    this.#end = end;
    const { panel } = returnPanel(series, {
      minReturns,
      maxReturns: Math.max(PANEL_ROWS, minReturns),
    });
    await this.#gate.useHistory(panel);
  }
}

// A venue, the gate in front of it, and the desk in front of the gate. Whoever
// runs it moves the market and calls step.
export class Session {
  readonly gate: Gate;
  readonly desk: Desk;
  readonly #returns: ReturnsFeed;

  constructor(gate: Gate, desk: Desk, returns: ReturnsFeed) {
    this.gate = gate;
    this.desk = desk;
    this.#returns = returns;
  }

  // One look by the gate, then what the desk has to do. The second look has
  // the gate write down what the orders did before time goes on.
  async step(): Promise<void> {
    await this.#returns.refresh();
    await this.gate.tick();
    await this.desk.onBar();
    if ((await this.desk.work()) > 0) await this.gate.tick();
  }

  async close(): Promise<void> {
    await this.desk.close();
    await this.gate.close();
  }
}

export async function openSession(options: SessionOptions): Promise<Session> {
  const { venue, journal, clock, config, history, mode, by } = options;
  const gate = await openGate({ ...options, name: config.name });
  try {
    const desk = await openDesk({
      config,
      journal,
      clock,
      market: readerOf(venue),
      gate: callerGate(gate),
      gateStream: riskStream(config.name),
      history,
      mode,
      by,
      ...(options.source === undefined ? {} : { source: options.source }),
      ...(options.start === undefined ? {} : { start: options.start }),
    });
    const returns = new ReturnsFeed(gate, history, options.limits);
    return new Session(gate, desk, returns);
  } catch (error) {
    await gate.close();
    throw error;
  }
}
