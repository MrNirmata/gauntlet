import { beforeEach, describe, expect, it } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { Prng } from "../../src/base/prng.ts";
import { FeedBuffer, type FeedEvent } from "../../src/market/feeds.ts";
import {
  MarketStream,
  type SocketConstructor,
  type Subscription,
} from "../../src/market/stream.ts";
import recorded from "./fixtures/stream.json" with { type: "json" };

const START = 1_797_989_000_000;

type Listener = (event: {
  data?: unknown;
  code?: number;
  reason?: string;
}) => void;

// Behaves as the server was seen to: it answers in order, repeats the last
// trades on every trades subscription, and hangs up without a word on a trades
// feed of a symbol it does not know.
class FakeExchange {
  readonly sockets: FakeSocket[] = [];
  readonly tape: { t: number; id: number }[] = [];
  // What a new connection does.
  mode: "open" | "refuse" | "hang" = "open";
  readonly WebSocket: SocketConstructor;

  constructor() {
    const exchange = this;
    this.WebSocket = class extends FakeSocket {
      constructor() {
        super(exchange);
      }
    };
  }

  get live(): FakeSocket {
    return this.sockets.at(-1) as FakeSocket;
  }

  trade(id: number, t: number): void {
    this.tape.push({ t, id });
    for (const socket of this.sockets) {
      if (socket.subscribed.has("trades"))
        socket.say("trades", [tradeOf({ t, id })]);
    }
  }
}

function tradeOf({ t, id }: { t: number; id: number }) {
  return {
    coin: "BTC",
    side: "B",
    px: "100.0",
    sz: "1.0",
    time: t,
    tid: id,
    hash: "0x0",
    users: ["", ""],
  };
}

class FakeSocket {
  readonly sent: {
    method: string;
    subscription?: { type: string; coin: string };
  }[] = [];
  readonly subscribed = new Set<string>();
  readonly #exchange: FakeExchange;
  readonly #listeners = new Map<string, Listener[]>();
  // Nothing goes in or out, and nobody is told.
  dead = false;
  closed = false;

  constructor(exchange: FakeExchange) {
    this.#exchange = exchange;
    exchange.sockets.push(this);
    const { mode } = exchange;
    if (mode === "hang") return;
    queueMicrotask(() => {
      if (mode === "open") this.#emit("open", {});
      else this.hangUp();
    });
  }

  addEventListener(type: string, listener: Listener): void {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener]);
  }

  #emit(type: string, event: Parameters<Listener>[0]): void {
    for (const listener of this.#listeners.get(type) ?? []) listener(event);
  }

  say(channel: string, data?: unknown): void {
    this.raw(JSON.stringify({ channel, data }));
  }

  raw(data: unknown): void {
    if (!this.dead) this.#emit("message", { data });
  }

  hangUp(): void {
    if (this.closed) return;
    this.closed = true;
    this.subscribed.clear();
    this.#emit("close", { code: 1006, reason: "" });
  }

  close(): void {
    this.closed = true;
    this.subscribed.clear();
  }

  send(text: string): void {
    if (this.closed) return;
    const message = JSON.parse(text);
    this.sent.push(message);
    if (this.dead) return;
    const { method, subscription } = message;
    if (method === "ping") this.say("pong");
    if (method === "unsubscribe") this.subscribed.delete(subscription.type);
    if (method !== "subscribe") return;
    if (subscription.coin === "NOPE") {
      if (subscription.type === "trades") this.hangUp();
      else
        this.say(
          "error",
          `Invalid subscription ${JSON.stringify(subscription)}`,
        );
      return;
    }
    this.subscribed.add(subscription.type);
    this.say("subscriptionResponse", { method, subscription });
    if (subscription.type === "trades" && this.#exchange.tape.length > 0) {
      this.say("trades", this.#exchange.tape.slice(-30).map(tradeOf));
    }
  }
}

// Reads a feed to its end in the background and writes down what came.
function collect<T>(subscription: Subscription<T>) {
  const events: FeedEvent<T>[] = [];
  const outcome = { events, done: false, error: undefined as unknown };
  void (async () => {
    try {
      for await (const event of subscription) events.push(event);
      outcome.done = true;
    } catch (error) {
      outcome.error = error;
    }
  })();
  return outcome;
}

function bookAt(t: number) {
  return {
    coin: "BTC",
    time: t,
    levels: [
      [{ px: "100.0", sz: "1.0", n: 1 }],
      [{ px: "101.0", sz: "1.0", n: 1 }],
    ],
  };
}

function candleAt(t: number, trades: number, close = "100.5") {
  return {
    t,
    T: t + 59_999,
    s: "BTC",
    i: "1m",
    o: "100.0",
    c: close,
    h: "200.0",
    l: "50.0",
    v: String(trades),
    n: trades,
  };
}

const kinds = (events: readonly FeedEvent<unknown>[]): string[] =>
  events.map((event) =>
    event.type === "data" ? "data" : `${event.type}:${event.reason}`,
  );

const TRADES = { type: "trades", symbol: "BTC" } as const;
const BOOK = { type: "l2Book", symbol: "BTC", depth: "fast" } as const;
const CANDLES = { type: "candle", symbol: "BTC", interval: "1m" } as const;

let clock: VirtualClock;
let exchange: FakeExchange;
let stream: MarketStream;

beforeEach(() => {
  clock = new VirtualClock(START);
  exchange = new FakeExchange();
  stream = new MarketStream({
    WebSocket: exchange.WebSocket,
    clock,
    prng: new Prng(5),
  });
});

describe("MarketStream", () => {
  it("reads the recorded messages of every feed", async () => {
    const trades = collect(stream.subscribe(TRADES));
    const books = collect(stream.subscribe(BOOK));
    const candles = collect(stream.subscribe(CANDLES));
    const contexts = collect(
      stream.subscribe({ type: "activeAssetCtx", symbol: "BTC" }),
    );
    await clock.advance(10);
    for (const message of recorded.messages)
      exchange.live.raw(JSON.stringify(message));
    await clock.advance(10);
    expect(trades.events).toHaveLength(4);
    expect(books.events).toHaveLength(2);
    expect(books.events[0]).toMatchObject({ value: { bids: { length: 5 } } });
    expect(candles.events).toHaveLength(2);
    expect(contexts.events).toHaveLength(2);
    const all = [trades, books, candles, contexts].flatMap(({ events }) =>
      kinds(events),
    );
    expect(new Set(all)).toEqual(new Set(["data"]));
    expect(stream.status()).toMatchObject({ state: "open", reconnects: 0 });
  });

  it("subscribes again after a drop, and passes no trade on twice", async () => {
    const trades = collect(stream.subscribe(TRADES));
    await clock.advance(10);
    for (let id = 1; id <= 5; id += 1) exchange.trade(id, START + id);
    exchange.live.hangUp();
    // Two trades that only the replay after the reconnect has.
    exchange.trade(6, START + 6);
    exchange.trade(7, START + 7);
    await clock.advance(5_000);
    exchange.trade(8, START + 8);
    await clock.advance(10);
    expect(exchange.sockets).toHaveLength(2);
    const ids = trades.events.flatMap((e) =>
      e.type === "data" ? [e.value.id] : [],
    );
    expect(ids).toEqual(["1", "2", "3", "4", "5", "6", "7", "8"]);
    // The replay overlaps with what came before, so nothing can be missing.
    expect(kinds(trades.events).filter((kind) => kind !== "data")).toEqual([
      "silent:disconnected",
    ]);
  });

  it("marks a gap when the replay does not reach back to the last trade", async () => {
    const trades = collect(stream.subscribe(TRADES));
    await clock.advance(10);
    exchange.trade(1, START + 1);
    exchange.live.hangUp();
    for (let id = 2; id <= 40; id += 1) exchange.trade(id, START + id);
    await clock.advance(5_000);
    expect(trades.events[2]).toEqual({
      type: "gap",
      reason: "reconnect",
      from: START + 1,
      to: START + 11,
      dropped: 0,
    });
    expect(trades.events).toHaveLength(3 + 30);
  });

  it("marks a gap in the book after a drop, and drops a book that is older", async () => {
    const books = collect(stream.subscribe(BOOK));
    await clock.advance(10);
    exchange.live.say("l2Book", bookAt(START + 100));
    exchange.live.hangUp();
    await clock.advance(5_000);
    for (const t of [90, 100, 700, 700])
      exchange.live.say("l2Book", bookAt(START + t));
    await clock.advance(10);
    expect(kinds(books.events)).toEqual([
      "data",
      "silent:disconnected",
      "gap:reconnect",
      "data",
    ]);
    expect(books.events[2]).toMatchObject({
      from: START + 100,
      to: START + 700,
    });
  });

  it("calls a candle closed only when it saw the end of it", async () => {
    const candles = collect(stream.subscribe(CANDLES));
    await clock.advance(10);
    const minute = Math.floor(START / 60_000) * 60_000;
    const say = (n: number, trades: number, close?: string) =>
      exchange.live.say("candle", candleAt(minute + n * 60_000, trades, close));
    say(0, 1);
    say(0, 1);
    say(0, 2, "102.0");
    say(1, 1);
    exchange.live.hangUp();
    await clock.advance(5_000);
    // The end of candle 1 was during the drop.
    say(2, 1);
    say(4, 1);
    await clock.advance(10);
    const seen = candles.events.map((event) =>
      event.type === "data"
        ? `${(event.t - minute) / 60_000} ${event.value.candle.trades}${event.value.closed ? " closed" : ""}`
        : `${event.type}:${event.reason}`,
    );
    expect(seen).toEqual([
      "0 1",
      "0 2",
      "0 2 closed",
      "1 1",
      "silent:disconnected",
      "gap:reconnect",
      "2 1",
      "2 1 closed",
      "gap:skipped",
      "4 1",
    ]);
  });

  it("gives up a connection that went quiet without closing", async () => {
    stream.subscribe(TRADES);
    await clock.advance(10);
    const first = exchange.live;
    // Alive: quiet feeds, but a pong for every ping.
    await clock.advance(300_000);
    expect(exchange.sockets).toHaveLength(1);
    const pings = first.sent.filter(({ method }) => method === "ping").length;
    expect(pings).toBeGreaterThanOrEqual(300 / 21);
    expect(pings).toBeLessThanOrEqual(1 + 300 / 20);
    first.dead = true;
    await clock.advance(43_000);
    expect(exchange.sockets).toHaveLength(1);
    await clock.advance(5_000);
    expect(first.closed).toBe(true);
    expect(exchange.sockets).toHaveLength(2);
    expect(stream.status().feeds[0]?.acknowledged).toBe(true);
  });

  it("ignores what an abandoned socket still says", async () => {
    const books = collect(stream.subscribe(BOOK));
    await clock.advance(10);
    const first = exchange.live;
    first.hangUp();
    await clock.advance(5_000);
    first.say("l2Book", bookAt(START + 1));
    first.hangUp();
    await clock.advance(10);
    expect(kinds(books.events)).toEqual(["silent:disconnected"]);
    expect(stream.status().state).toBe("open");
  });

  it("says once that a book went silent while the connection is fine", async () => {
    const books = collect(stream.subscribe(BOOK));
    await clock.advance(10);
    exchange.live.say("l2Book", bookAt(START + 1));
    await clock.advance(30_000);
    exchange.live.say("l2Book", bookAt(START + 2));
    await clock.advance(1_000);
    expect(kinds(books.events)).toEqual(["data", "silent:quiet", "data"]);
    expect(books.events[1]).toMatchObject({ t: expect.any(Number) });
    const silence = books.events[1] as { t: number };
    expect(silence.t - START).toBeLessThanOrEqual(6_100);
  });

  it("waits longer after each failure and stays under the connection limit", async () => {
    exchange.mode = "refuse";
    const times: number[] = [];
    const sockets = exchange.sockets;
    stream.subscribe(TRADES);
    for (let second = 0; second < 600; second += 1) {
      const before = sockets.length;
      await clock.advance(1000);
      for (let made = before; made < sockets.length; made += 1)
        times.push(second);
    }
    expect(times.length).toBeGreaterThan(15);
    for (const start of times) {
      const inside = times.filter((t) => t >= start && t < start + 60);
      expect(inside.length).toBeLessThanOrEqual(20);
    }
    const waits = times.slice(-5).map((t, i, all) => t - (all[i - 1] ?? t));
    expect(Math.max(...waits)).toBeGreaterThanOrEqual(15);
    exchange.mode = "open";
    await clock.advance(31_000);
    expect(stream.status().state).toBe("open");
  });

  it("does not wait forever for a socket that never opens", async () => {
    exchange.mode = "hang";
    stream.subscribe(TRADES);
    await clock.advance(9_000);
    expect(exchange.sockets).toHaveLength(1);
    exchange.mode = "open";
    await clock.advance(3_000);
    expect(exchange.sockets).toHaveLength(2);
    expect(stream.status().state).toBe("open");
  });

  it("finds the subscription that makes the exchange hang up, and keeps the others", async () => {
    exchange.trade(1, START);
    const bad = collect(stream.subscribe({ type: "trades", symbol: "NOPE" }));
    const good = collect(stream.subscribe(TRADES));
    const books = collect(stream.subscribe(BOOK));
    await clock.advance(20_000);
    expect(bad.error).toMatchObject({ code: "not-found" });
    expect(good.error).toBeUndefined();
    expect(books.error).toBeUndefined();
    expect(exchange.sockets).toHaveLength(4);
    // It goes last from the second try on, so the others are not held up.
    const order = exchange.sockets.map(({ sent }) =>
      sent.findIndex(({ subscription }) => subscription?.coin === "NOPE"),
    );
    expect(order).toEqual([1, 3, 3, -1]);
    expect(stream.status()).toMatchObject({
      state: "open",
      feeds: [{ acknowledged: true }, { acknowledged: true }],
    });
    expect(good.events.filter(({ type }) => type === "data")).toHaveLength(1);
  });

  it("rejects a subscription that the exchange turns down in words", async () => {
    const bad = collect(
      stream.subscribe({ type: "activeAssetCtx", symbol: "NOPE" }),
    );
    stream.subscribe(TRADES);
    await clock.advance(1_000);
    expect(bad.error).toMatchObject({ code: "not-found" });
    expect(exchange.sockets).toHaveLength(1);
    expect(stream.status().feeds).toHaveLength(1);
  });

  it("marks a message that does not decode, and starts over after one that is not JSON", async () => {
    const books = collect(stream.subscribe(BOOK));
    await clock.advance(10);
    exchange.live.say("l2Book", {
      ...bookAt(START),
      levels: [[{ px: "x" }], []],
    });
    await clock.advance(10);
    expect(kinds(books.events)).toEqual(["gap:undecodable"]);
    exchange.live.raw("{");
    await clock.advance(5_000);
    expect(exchange.sockets).toHaveLength(2);
    exchange.live.raw(new ArrayBuffer(4));
    await clock.advance(5_000);
    expect(exchange.sockets).toHaveLength(3);
  });

  it("unsubscribes when a reader stops, and hangs up after the last one", async () => {
    const books = stream.subscribe(BOOK);
    stream.subscribe(TRADES);
    await clock.advance(10);
    const socket = exchange.live;
    socket.say("l2Book", bookAt(START + 1));
    for await (const _ of books) break;
    await clock.advance(10);
    expect(socket.sent.at(-1)).toMatchObject({
      method: "unsubscribe",
      subscription: { type: "l2Book", coin: "BTC" },
    });
    expect(() => stream.subscribe(TRADES)).toThrow("already subscribed");
    const again = stream.subscribe(BOOK);
    again.close();
    expect(await again.next()).toEqual({ value: undefined, done: true });
    expect(stream.status().feeds).toHaveLength(1);
  });

  it("ends every reader when it is closed, and leaves no timer behind", async () => {
    const trades = collect(stream.subscribe(TRADES));
    const books = collect(stream.subscribe(BOOK));
    await clock.advance(10);
    stream.close();
    await clock.advance(10);
    expect([trades.done, books.done]).toEqual([true, true]);
    expect(exchange.live.closed).toBe(true);
    expect(clock.pending).toBe(0);
    expect(() => stream.subscribe(TRADES)).toThrow("closed");
  });

  it("is idle again after the last feed, and connects for a new one", async () => {
    const first = stream.subscribe(TRADES);
    await clock.advance(10);
    first.close();
    await clock.advance(10);
    expect(exchange.live.closed).toBe(true);
    expect(stream.status().state).toBe("idle");
    expect(clock.pending).toBe(0);
    stream.subscribe(BOOK);
    await clock.advance(10);
    expect(exchange.sockets).toHaveLength(2);
    expect(stream.status().state).toBe("open");
  });
});

describe("FeedBuffer", () => {
  const data = (t: number): FeedEvent<number> => ({
    type: "data",
    value: t,
    t,
    receivedAt: t,
  });

  it("drops the oldest events for a slow reader and says how many and when", async () => {
    const buffer = new FeedBuffer<number>(3);
    for (let t = 1; t <= 10; t += 1) buffer.push(data(t));
    expect(buffer.size).toBe(3);
    const read = async () => (await buffer.next()).value;
    expect(await read()).toEqual({
      type: "gap",
      reason: "overflow",
      from: 1,
      to: 7,
      dropped: 7,
    });
    expect([await read(), await read(), await read()]).toEqual(
      [8, 9, 10].map(data),
    );
  });

  it("does not lose a gap that is itself dropped", async () => {
    const buffer = new FeedBuffer<number>(2);
    buffer.push({
      type: "gap",
      reason: "reconnect",
      from: 0,
      to: 50,
      dropped: 0,
    });
    for (const t of [51, 52, 53]) buffer.push(data(t));
    expect((await buffer.next()).value).toEqual({
      type: "gap",
      reason: "overflow",
      from: 0,
      to: 51,
      dropped: 1,
    });
  });

  it("gives every event exactly once, in order, however reads and writes fall", async () => {
    for (let seed = 0; seed < 50; seed += 1) {
      const prng = new Prng(seed);
      const buffer = new FeedBuffer<number>(1 + prng.int(8));
      let written = 0;
      let expected = 1;
      const check = (event: FeedEvent<number> | undefined): void => {
        if (event?.type === "gap") {
          expect([event.from, event.dropped], `seed ${seed}`).toEqual([
            expected,
            event.to - expected + 1,
          ]);
          expected = event.to + 1;
        } else {
          expect(event?.t, `seed ${seed}`).toBe(expected);
          expected += 1;
        }
      };
      for (let step = 0; step < 300; step += 1) {
        if (prng.chance(0.6)) {
          written += 1;
          buffer.push(data(written));
        } else if (expected <= written) {
          check((await buffer.next()).value);
        } else {
          const waiting = buffer.next();
          written += 1;
          buffer.push(data(written));
          check((await waiting).value);
        }
      }
      buffer.end();
      for (
        let rest = await buffer.next();
        !rest.done;
        rest = await buffer.next()
      )
        check(rest.value);
      expect(expected, `seed ${seed}`).toBe(written + 1);
    }
  });
});
