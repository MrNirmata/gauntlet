import type { Clock } from "../../src/base/clock.ts";
import type { JsonObject } from "../../src/base/json.ts";
import type { AppendInput, Journal } from "../../src/journal/types.ts";
import type { RiskLimits } from "../../src/risk/types.ts";
import type { Exchange } from "../../src/venue/exchange.ts";

// A second opinion that shares no code with the gate. It works in floats, on
// what the exchange itself knows, and hears of an approval in the same turn
// in which it is made, from the append to the journal.

type Order = {
  readonly id: string;
  readonly symbol: string;
  readonly side: number;
  readonly size: number;
  readonly price: number;
  readonly trigger: number;
  // Whether the trigger waits for the mark to rise, or for it to fall.
  readonly rising: boolean;
  readonly reduceOnly: boolean;
  readonly origin: string;
};

const SLACK = 1e-6;
const FEE = 0.0005;

export class Oracle {
  readonly violations: string[] = [];
  approvals = 0;
  reductions = 0;
  readonly refusals = new Map<string, number>();
  readonly #exchange: Exchange;
  readonly #clock: Clock;
  readonly #limitsOf: () => RiskLimits;
  // Approved and not known to be over.
  readonly #live = new Map<string, Order>();
  readonly #dead = new Set<string>();
  readonly #seen = new Set<string>();
  #times: number[] = [];
  #killed = false;

  constructor(exchange: Exchange, clock: Clock, limitsOf: () => RiskLimits) {
    this.#exchange = exchange;
    this.#clock = clock;
    this.#limitsOf = limitsOf;
  }

  // The journal that the gate is given.
  tap(journal: Journal, delay: () => Promise<void>): Journal {
    return {
      ...bound(journal),
      append: async (records, options) => {
        for (const record of records) this.#hear(record);
        const appended = journal.append(records, options);
        await delay();
        return appended;
      },
    };
  }

  // An order that was given up, or never sent, must not be there.
  finish(): void {
    for (const id of this.#dead) {
      const state = this.#exchange.order("desk", id);
      if (state) this.violations.push(`${id} was given up: ${state.status}`);
    }
  }

  #hear({ type, data }: AppendInput): void {
    const body = data as JsonObject;
    if (type === "kill") this.#killed = true;
    if (type === "release") this.#killed = false;
    if (type === "order-ended") {
      const id = String(body.clientId);
      this.#live.delete(id);
      if (body.ending === "absent" || body.ending === "withheld") {
        this.#dead.add(id);
      }
    }
    if (type !== "decision" || body.dryRun === true) return;
    if (body.approved !== true) {
      for (const item of body.findings as JsonObject[]) {
        if (item.ok === true) continue;
        const check = String(item.check);
        this.#refusals(check);
      }
      return;
    }
    const raw = body.order as JsonObject;
    const trigger = raw.trigger as JsonObject | undefined;
    this.#judge({
      id: String(raw.clientId),
      symbol: String(raw.symbol),
      side: raw.side === "buy" ? 1 : -1,
      size: Number(raw.size),
      price: Number(raw.price),
      trigger: Number(trigger?.price ?? 0),
      rising: (raw.side === "buy") === (trigger?.kind === "stop"),
      reduceOnly: raw.reduceOnly === true,
      origin: String((body.inputs as JsonObject).origin),
    });
  }

  #refusals(check: string): void {
    this.refusals.set(check, (this.refusals.get(check) ?? 0) + 1);
  }

  #judge(order: Order): void {
    const limits = this.#limitsOf();
    const now = this.#clock.now();
    const account = this.#exchange.account("desk");
    const expect = (ok: boolean, what: string): void => {
      if (!ok) this.violations.push(`${order.id} ${what}`);
    };
    const units = (value: bigint): number => Number(value) / 1e8;
    const markOf = (symbol: string): number =>
      units(this.#exchange.markPrice(symbol) ?? 0n);

    expect(!this.#seen.has(order.id), "was approved twice");
    this.#seen.add(order.id);
    expect(order.size > 0 && order.price > 0, "has no size or price");
    expect(
      !this.#killed || order.origin === "flatten",
      "went past the kill switch",
    );

    const rows = new Map<string, { at: number; buys: number; sells: number }>();
    const rowOf = (symbol: string) => {
      const row = rows.get(symbol) ?? { at: 0, buys: 0, sells: 0 };
      rows.set(symbol, row);
      return row;
    };
    for (const { symbol, size } of account.positions) {
      rowOf(symbol).at = units(size);
    }
    let live = 0;
    let costs = 0;
    let closing = 0;
    const count = (item: Order, left: number): void => {
      live += 1;
      const mark = markOf(item.symbol);
      const worth = left * Math.max(mark, item.price, item.trigger);
      const row = rowOf(item.symbol);
      if (item.side > 0) row.buys += worth;
      else row.sells += worth;
      const from = item.trigger || mark;
      costs +=
        Math.max(0, item.side * (item.price - from)) * left + worth * FEE;
      if (item.symbol === order.symbol && item.side === order.side) {
        closing += left;
      }
    };
    for (const [id, item] of this.#live) {
      const state = this.#exchange.order("desk", id);
      const over =
        state && state.status !== "open" && state.status !== "pending-trigger";
      if (over) this.#live.delete(id);
      else count(item, item.size - units(state?.filled ?? 0n));
    }
    count(order, order.size);
    this.#live.set(order.id, order);
    this.approvals += 1;

    const mark = markOf(order.symbol);
    const from = order.trigger || mark;
    if (order.trigger) {
      expect(
        order.rising ? mark < order.trigger : mark > order.trigger,
        "has a trigger that does not wait",
      );
    }
    expect(
      Math.abs(order.price - from) / from <= limits.priceCollar + SLACK,
      "is outside the collar",
    );
    const own = order.size * Math.max(mark, order.price, order.trigger);
    expect(own <= units(limits.maxOrderNotional) + SLACK, `is worth ${own}`);
    this.#times = this.#times.filter((t) => t > now - 60_000);
    this.#times.push(now);
    if (order.origin !== "flatten") {
      expect(
        this.#times.length <= limits.maxOrdersPerMinute,
        "is one too many in a minute",
      );
    }

    const held = rowOf(order.symbol).at;
    if (order.reduceOnly) {
      // All that can fill on this side only brings the position to zero.
      expect(
        -order.side * held >= closing - SLACK,
        `reduces ${held} by ${closing}`,
      );
      this.reductions += 1;
      return;
    }
    expect(live <= limits.maxOpenOrders, `is open order ${live}`);
    let gross = 0;
    let low = 0;
    let high = 0;
    for (const [symbol, row] of rows) {
      const value = row.at * markOf(symbol);
      const top = value + row.buys;
      const bottom = value - row.sells;
      const worst = Math.max(Math.abs(top), Math.abs(bottom));
      if (symbol === order.symbol) {
        expect(
          worst <= units(limits.maxPositionNotional) + SLACK,
          `takes ${symbol} to ${worst}`,
        );
      }
      gross += worst;
      low += bottom;
      high += top;
    }
    const net = Math.max(Math.abs(low), Math.abs(high));
    const equity = units(account.equity) - costs;
    expect(gross <= units(limits.maxGrossExposure) + SLACK, `gross ${gross}`);
    expect(net <= units(limits.maxNetExposure) + SLACK, `net ${net}`);
    expect(
      equity > 0 && gross / equity <= limits.maxLeverage + SLACK,
      `leverage ${gross / equity}`,
    );
  }
}

export function bound(journal: Journal): Journal {
  return {
    append: (records, options) => journal.append(records, options),
    read: (options) => journal.read(options),
    version: (stream) => journal.version(stream),
    streams: (prefix) => journal.streams(prefix),
    head: () => journal.head(),
    subscribe: (listener) => journal.subscribe(listener),
    verify: () => journal.verify(),
    close: () => journal.close(),
  };
}
