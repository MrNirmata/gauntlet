import { VirtualClock } from "../../src/base/clock.ts";
import { type Fixed, fixed } from "../../src/base/fixed.ts";
import type { Side } from "../../src/market/types.ts";
import type { ExchangeEvent } from "../../src/venue/events.ts";
import { Exchange } from "../../src/venue/exchange.ts";
import { BTC, type MarketSpec } from "../../src/venue/rules.ts";
import type { OrderRequest, OrderState } from "../../src/venue/types.ts";

// 1 January 2025, 00:00 UTC.
export const START = 1_735_689_600_000;

export type World = {
  readonly clock: VirtualClock;
  readonly exchange: Exchange;
  readonly events: ExchangeEvent[];
  // Opens an account with a deposit.
  join(id: string, deposit: number): void;
  order(
    account: string,
    side: Side,
    size: number | string,
    price: number | string,
    extra?: Partial<OrderRequest>,
  ): OrderState;
  mark(price: number | string, symbol?: string): void;
};

export function world(
  options: {
    readonly markets?: readonly MarketSpec[];
    readonly pricing?: "internal" | "external";
    readonly insuranceFund?: number;
    readonly price?: number;
  } = {},
): World {
  const clock = new VirtualClock(START);
  const events: ExchangeEvent[] = [];
  const pricing = options.pricing ?? "external";
  const markets = options.markets ?? [BTC];
  const exchange = new Exchange({
    clock,
    markets,
    pricing,
    insuranceFund: fixed(options.insuranceFund ?? 1_000_000),
    onEvent: (event) => events.push(event),
  });
  const first = markets[0]?.instrument.symbol ?? "";
  const mark = (price: number | string, symbol = first): void => {
    if (pricing === "external") exchange.pushMark(symbol, fixed(price));
    else exchange.pushOracle(symbol, fixed(price));
  };
  mark(options.price ?? 50_000);
  let count = 0;
  return {
    clock,
    exchange,
    events,
    mark,
    join(id, deposit) {
      exchange.openAccount(id);
      exchange.deposit(id, fixed(deposit));
    },
    order(account, side, size, price, extra = {}) {
      count += 1;
      return exchange.place(account, {
        clientId: `n${count}`,
        symbol: first,
        side,
        size: fixed(size),
        price: fixed(price),
        tif: "gtc",
        reduceOnly: false,
        ...extra,
      });
    },
  };
}

export function sizeOf(exchange: Exchange, account: string): Fixed {
  return exchange.account(account).positions[0]?.size ?? fixed(0);
}
