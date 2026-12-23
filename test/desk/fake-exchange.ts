import type { VirtualClock } from "../../src/base/clock.ts";
import type { FetchLike, SocketConstructor } from "../../src/market/index.ts";
import { fundingSeries, HOUR_MS } from "../../src/market/index.ts";
import type { MarketData } from "../../src/research/index.ts";
import { flat, PRICES, START } from "./world.ts";

export const RATE = 0.0001;

type Listener = (event: { data?: unknown; code?: number }) => void;

// The public side of the exchange as far as the desk reads it: the info
// endpoint and the feeds, in the format that was recorded from the real one.
// There is nothing here that takes an order.
export class FakeExchange {
  readonly clock: VirtualClock;
  readonly prices: Record<string, number> = { ...PRICES };
  readonly sockets: FakeSocket[] = [];
  readonly asked: string[] = [];
  // Quotes that are sent. Off, the connection stays and says nothing.
  quotes = true;
  // Whether a connection can be made.
  online = true;
  // Hours whose funding is not published yet.
  readonly unpaid = new Set<number>();
  readonly WebSocket: SocketConstructor;

  constructor(clock: VirtualClock) {
    this.clock = clock;
    const exchange = this;
    this.WebSocket = class extends FakeSocket {
      constructor() {
        super(exchange);
      }
    };
  }

  readonly fetch: FetchLike = async (_url, init) => {
    const body = JSON.parse(init.body);
    this.asked.push(body.type);
    if (!this.online) throw new TypeError("fetch failed");
    return Response.json(this.#answer(body), {
      headers: { date: new Date(this.clock.now()).toUTCString() },
    });
  };

  #answer(body: Record<string, unknown>): unknown {
    const symbols = Object.keys(this.prices);
    switch (body.type) {
      case "metaAndAssetCtxs":
        return [
          {
            universe: symbols.map((name) => ({
              name,
              szDecimals: 2,
              maxLeverage: 20,
            })),
          },
          symbols.map((name) => this.context(name)),
        ];
      case "candleSnapshot": {
        const { coin, startTime, endTime } = body.req as {
          coin: string;
          startTime: number;
          endTime: number;
        };
        const price = String(PRICES[coin]);
        const rows = [];
        const first = Math.ceil(startTime / HOUR_MS) * HOUR_MS;
        for (let t = first; t <= Math.min(endTime, this.clock.now()); ) {
          const T = t + HOUR_MS - 1;
          const flatCandle = { o: price, h: price, l: price, c: price };
          rows.push({
            t,
            T,
            s: coin,
            i: "1h",
            ...flatCandle,
            v: "100000",
            n: 1,
          });
          t += HOUR_MS;
        }
        return rows;
      }
      case "fundingHistory": {
        const { coin, startTime, endTime } = body as {
          coin: string;
          startTime: number;
          endTime: number;
        };
        const rows = [];
        const first = Math.ceil(startTime / HOUR_MS) * HOUR_MS;
        const until = Math.min(endTime, this.clock.now());
        for (let time = first; time <= until; time += HOUR_MS) {
          if (this.unpaid.has(time)) continue;
          const rate = String(RATE);
          rows.push({ coin, fundingRate: rate, premium: "0", time });
        }
        return rows;
      }
      default:
        throw new Error(`nobody asks for ${String(body.type)}`);
    }
  }

  context(symbol: string) {
    const price = String(this.prices[symbol]);
    return {
      funding: String(RATE),
      openInterest: "1",
      prevDayPx: price,
      dayNtlVlm: "1",
      dayBaseVlm: "1",
      oraclePx: price,
      markPx: price,
      midPx: price,
    };
  }

  // What the feeds send in half a second.
  tick(): void {
    if (!this.quotes) return;
    const time = this.clock.now();
    for (const socket of this.sockets) {
      for (const [symbol, price] of Object.entries(this.prices)) {
        const levels = [0.9998, 1.0002].map((factor) => [
          {
            px: String(Number((price * factor).toPrecision(5))),
            sz: "2000",
            n: 3,
          },
        ]);
        socket.say("l2Book", symbol, { coin: symbol, time, levels });
        const ctx = this.context(symbol);
        socket.say("activeAssetCtx", symbol, { coin: symbol, ctx });
      }
    }
  }

  // The connection breaks, for everybody.
  hangUp(): void {
    for (const socket of this.sockets.splice(0)) socket.hangUp();
  }
}

class FakeSocket {
  readonly #listeners = new Map<string, Listener[]>();
  readonly #subscribed = new Set<string>();
  readonly #exchange: FakeExchange;
  #closed = false;

  constructor(exchange: FakeExchange) {
    this.#exchange = exchange;
    queueMicrotask(() => {
      if (!exchange.online) {
        this.hangUp();
        return;
      }
      exchange.sockets.push(this);
      this.#emit("open", {});
    });
  }

  addEventListener(type: string, listener: Listener): void {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener]);
  }

  #emit(type: string, event: Parameters<Listener>[0]): void {
    for (const listener of this.#listeners.get(type) ?? []) listener(event);
  }

  say(channel: string, symbol: string, data: unknown): void {
    if (!this.#subscribed.has(`${channel} ${symbol}`)) return;
    this.#emit("message", { data: JSON.stringify({ channel, data }) });
  }

  send(text: string): void {
    const { method, subscription } = JSON.parse(text);
    if (method === "ping") {
      this.#emit("message", { data: JSON.stringify({ channel: "pong" }) });
    }
    if (method !== "subscribe") return;
    this.#subscribed.add(`${subscription.type} ${subscription.coin}`);
    const data = { method, subscription };
    this.#emit("message", {
      data: JSON.stringify({ channel: "subscriptionResponse", data }),
    });
  }

  hangUp(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#subscribed.clear();
    this.#emit("close", { code: 1006 });
  }

  close(): void {
    const { sockets } = this.#exchange;
    if (sockets.includes(this)) sockets.splice(sockets.indexOf(this), 1);
    this.hangUp();
  }
}

// Bars and funding up to START.
export function recorded(): MarketData {
  const data = flat(0);
  const first = data.manifest.from + HOUR_MS;
  const rows = (symbol: string) =>
    Array.from({ length: (START - first) / HOUR_MS + 1 }, (_, at) => ({
      t: first + at * HOUR_MS,
      symbol,
      rate: RATE,
      premium: 0,
    }));
  return {
    ...data,
    funding: new Map(
      data.manifest.symbols.map((symbol) => [
        symbol,
        fundingSeries(symbol, rows(symbol)),
      ]),
    ),
  };
}
