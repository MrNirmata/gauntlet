import { VirtualClock } from "../base/clock.ts";
import { type Fixed, fixed, min, sub } from "../base/fixed.ts";
import { Prng } from "../base/prng.ts";
import type { Side } from "../market/types.ts";
import { crosses, OrderBook, opposite, RestingOrder } from "./book.ts";
import { EventLog } from "./events.ts";
import { Exchange } from "./exchange.ts";
import { BTC } from "./rules.ts";
import type { OrderRequest } from "./types.ts";

export type BenchResult = {
  readonly name: string;
  readonly operations: number;
  // Orders that traded at once, whole or in part.
  readonly crossed: number;
  readonly seconds: number;
  readonly perSecond: number;
};

const LIVE_ORDERS = 5000;
const ACCOUNTS = 20;

type Flow = {
  readonly side: Side;
  readonly price: Fixed;
  readonly size: Fixed;
  // Which live order is cancelled when there are too many.
  readonly cancel: number;
};

// Orders around one price: most rest within fifty ticks, about one in seven
// crosses. Made before the clock starts.
function makeFlow(prng: Prng, count: number): Flow[] {
  return Array.from({ length: count }, () => {
    const side: Side = prng.chance(0.5) ? "buy" : "sell";
    const away = prng.int(60) - 8;
    return {
      side,
      price: fixed(60_000 + (side === "buy" ? -away : away)),
      size: fixed((1 + prng.int(100)) / 1000),
      cancel: prng.int(LIVE_ORDERS),
    };
  });
}

// The matching alone: no accounts, no margin, no events.
export function benchBook(
  seed: number,
  count: number,
  stopwatch: () => number,
): BenchResult {
  const flow = makeFlow(new Prng(seed), count);
  const book = new OrderBook<RestingOrder>();
  const live: RestingOrder[] = [];
  let operations = 0;
  let crossed = 0;
  const start = stopwatch();
  for (const { side, price, size, cancel } of flow) {
    const order = new RestingOrder(side, price, size);
    const other = opposite(side);
    operations += 1;
    while (order.remaining > 0n) {
      const maker = book.first(other);
      if (!maker || !crosses(side, price, maker.price)) break;
      const traded = min(order.remaining, maker.remaining);
      book.reduce(maker, traded);
      order.remaining = sub(order.remaining, traded);
    }
    if (order.remaining < size) crossed += 1;
    if (order.remaining === 0n) continue;
    book.add(order);
    if (live.length < LIVE_ORDERS) {
      live.push(order);
      continue;
    }
    const old = live[cancel] as RestingOrder;
    live[cancel] = order;
    if (old.level) {
      book.remove(old);
      operations += 1;
    }
  }
  return result("matching", operations, crossed, stopwatch() - start);
}

// The whole exchange: admission, margin on both sides of every trade, fees,
// positions, liquidation checks.
export function benchExchange(
  seed: number,
  count: number,
  stopwatch: () => number,
  logged: boolean,
): BenchResult {
  const log = new EventLog(0);
  const exchange = new Exchange({
    clock: new VirtualClock(0),
    markets: [BTC],
    pricing: "external",
    insuranceFund: fixed(1_000_000),
    ...(logged ? { onEvent: log.append } : {}),
  });
  const accounts = Array.from({ length: ACCOUNTS }, (_, index) => `a${index}`);
  for (const id of accounts) {
    exchange.openAccount(id);
    exchange.deposit(id, fixed(100_000_000));
  }
  exchange.pushMark("BTC", fixed(60_000));
  const requests = makeFlow(new Prng(seed), count).map(
    ({ cancel, ...rest }, index) => ({
      cancel,
      account: accounts[index % ACCOUNTS] as string,
      request: {
        ...rest,
        clientId: `c${index}`,
        symbol: "BTC",
        tif: "gtc",
        reduceOnly: false,
      } satisfies OrderRequest,
    }),
  );
  const live: { account: string; clientId: string }[] = [];
  let operations = 0;
  let crossed = 0;
  const start = stopwatch();
  for (const { account, request, cancel } of requests) {
    const order = exchange.place(account, request);
    operations += 1;
    if (order.filled > 0n) crossed += 1;
    if (order.status !== "open") continue;
    const placed = { account, clientId: request.clientId };
    if (live.length < LIVE_ORDERS) {
      live.push(placed);
      continue;
    }
    const old = live[cancel] as { account: string; clientId: string };
    live[cancel] = placed;
    exchange.cancel(old.account, old.clientId);
    operations += 1;
  }
  return result(
    logged ? "exchange with event log" : "exchange",
    operations,
    crossed,
    stopwatch() - start,
  );
}

function result(
  name: string,
  operations: number,
  crossed: number,
  ms: number,
): BenchResult {
  const seconds = ms / 1000;
  return {
    name,
    operations,
    crossed,
    seconds,
    perSecond: seconds > 0 ? Math.round(operations / seconds) : 0,
  };
}
