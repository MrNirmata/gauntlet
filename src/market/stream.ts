import { backoffMs, type RetryPolicy } from "../base/async.ts";
import type { Clock } from "../base/clock.ts";
import { GauntletError, messageOf, toGauntletError } from "../base/errors.ts";
import { isRecord, type Json, parseJson } from "../base/json.ts";
import { type Logger, silentLogger } from "../base/log.ts";
import type { Prng } from "../base/prng.ts";
import {
  type Feed,
  FeedBuffer,
  type FeedEvent,
  type FeedOf,
  type FeedTracker,
  type FeedType,
  type FeedValues,
  keyOfMessage,
  keyOfWire,
  silentAfterMs,
  TRACKERS,
  wireOf,
} from "./feeds.ts";
import { WeightLimiter } from "./limiter.ts";

export const STREAM_URL = "wss://api.hyperliquid.xyz/ws";

type SocketEvent = {
  readonly data?: unknown;
  readonly code?: number;
  readonly reason?: string;
};

// What is used of a WebSocket. The global one fits.
export type SocketLike = {
  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: SocketEvent) => void,
  ): void;
  send(data: string): void;
  close(): void;
};
export type SocketConstructor = new (url: string) => SocketLike;

export type StreamOptions = {
  readonly WebSocket: SocketConstructor;
  readonly clock: Clock;
  readonly prng: Prng;
  readonly url?: string;
  readonly log?: Logger;
};

export type SubscribeOptions = {
  // Events kept for a reader that is behind.
  readonly capacity?: number;
  // Quiet for this long means silent. The default is the feed's own.
  readonly silentAfterMs?: number;
};

export type Subscription<T> = AsyncIterable<FeedEvent<T>> & {
  readonly feed: Feed;
  // Rejects when the exchange turned the subscription down.
  next(): Promise<IteratorResult<FeedEvent<T>, undefined>>;
  close(): void;
};

export type StreamStatus = {
  readonly state: "idle" | "connecting" | "open" | "waiting" | "closed";
  // Connections made after the first one.
  readonly reconnects: number;
  readonly feeds: readonly {
    readonly feed: Feed;
    readonly acknowledged: boolean;
    // Undefined before the first message.
    readonly quietMs: number | undefined;
    readonly buffered: number;
  }[];
};

const TICK_MS = 1000;
const OPEN_TIMEOUT_MS = 10_000;
// The server hangs up after 60 seconds in which it sent nothing. A pong is
// something.
const PING_AFTER_MS = 20_000;
const DEAD_AFTER_MS = 45_000;
// A connection that lasted this long was a good one, and the next wait starts
// from the bottom.
const HEALTHY_MS = 60_000;
const BACKOFF: RetryPolicy = {
  attempts: Number.POSITIVE_INFINITY,
  baseMs: 500,
  maxMs: 30_000,
  jitter: 0.5,
};

// Documented for one IP address: 30 new connections and 2000 messages a
// minute, 1000 subscriptions. Some of it is left for others.
const CONNECTIONS_PER_MINUTE = 20;
const MESSAGES_PER_MINUTE = 1500;
const MAX_SUBSCRIPTIONS = 800;
const MINUTE_MS = 60_000;

const MAX_MESSAGE = 4 * 1024 * 1024;
const DEFAULT_CAPACITY = 1024;

// To some subscriptions with an unknown symbol the server answers by closing
// the connection, without a word. It handles messages in order, so the first
// one without an answer is the suspect. After this many closed connections it
// is given up, and the other feeds are left in peace.
const MAX_STRIKES = 3;

type Link = {
  readonly socket: SocketLike;
  readonly over: AbortController;
  readonly startedAt: number;
  openedAt: number | undefined;
  heardAt: number;
  pingedAt: number;
  // The server handled a message on this connection.
  answered: boolean;
  // Sent and not acknowledged, in order.
  readonly unanswered: Channel[];
  readonly end: (reason: string, byServer?: boolean) => void;
};

// One feed: its tracker, its buffer, and what the connection knows of it. The
// connection does not need to know what type the values have.
type Channel = {
  readonly feed: Feed;
  readonly key: string;
  readonly silentAfterMs: number;
  acknowledged: boolean;
  strikes: number;
  heardAt: number | undefined;
  silent: boolean;
  receive(data: unknown): void;
  silence(reason: "disconnected" | "quiet"): void;
  interrupt(): void;
  end(error?: GauntletError): void;
  buffered(): number;
};

function openChannel<T>(
  feed: Feed,
  tracker: FeedTracker<T>,
  buffer: FeedBuffer<T>,
  silentAfterMs: number,
  clock: Clock,
  log: Logger,
): Channel {
  const channel: Channel = {
    feed,
    key: keyOfWire(wireOf(feed)),
    silentAfterMs,
    acknowledged: false,
    strikes: 0,
    heardAt: undefined,
    silent: false,
    receive(data) {
      const now = clock.now();
      channel.heardAt = clock.monotonic();
      channel.silent = false;
      try {
        for (const event of tracker.accept(data, now)) buffer.push(event);
      } catch (error) {
        log.warn("a message does not decode", {
          feed: channel.key,
          problem: messageOf(error),
        });
        buffer.push({
          type: "gap",
          reason: "undecodable",
          from: now,
          to: now,
          dropped: 1,
        });
      }
    },
    silence(reason) {
      if (channel.silent) return;
      channel.silent = true;
      buffer.push({ type: "silent", reason, t: clock.now() });
    },
    interrupt() {
      channel.acknowledged = false;
      tracker.interrupt(clock.now());
      channel.silence("disconnected");
    },
    end: (error) => buffer.end(error),
    buffered: () => buffer.size,
  };
  return channel;
}

// One connection for any number of feeds. It is made with the first
// subscription, dropped with the last, and made again whenever it breaks.
export class MarketStream {
  readonly #options: StreamOptions;
  readonly #clock: Clock;
  readonly #log: Logger;
  readonly #channels = new Map<string, Channel>();
  readonly #connections: WeightLimiter;
  readonly #messages: WeightLimiter;
  readonly #closed = new AbortController();
  #link: Link | undefined;
  #state: StreamStatus["state"] = "idle";
  #made = 0;

  constructor(options: StreamOptions) {
    const { clock } = options;
    this.#options = options;
    this.#clock = clock;
    this.#log = options.log ?? silentLogger;
    this.#connections = new WeightLimiter({
      clock,
      budget: CONNECTIONS_PER_MINUTE,
      windowMs: MINUTE_MS,
    });
    this.#messages = new WeightLimiter({
      clock,
      budget: MESSAGES_PER_MINUTE,
      windowMs: MINUTE_MS,
    });
  }

  subscribe<K extends FeedType>(
    feed: FeedOf<K> & { readonly type: K },
    options: SubscribeOptions = {},
  ): Subscription<FeedValues[K]> {
    if (this.#closed.signal.aborted) {
      throw new GauntletError("cancelled", "the stream is closed");
    }
    const type: K = feed.type;
    const buffer = new FeedBuffer<FeedValues[K]>(
      options.capacity ?? DEFAULT_CAPACITY,
    );
    const channel = openChannel(
      feed,
      TRACKERS[type](feed),
      buffer,
      options.silentAfterMs ?? silentAfterMs(feed),
      this.#clock,
      this.#log,
    );
    if (this.#channels.has(channel.key)) {
      throw new GauntletError(
        "conflict",
        `already subscribed to ${feed.type} of ${feed.symbol}`,
      );
    }
    if (this.#channels.size >= MAX_SUBSCRIPTIONS) {
      throw new GauntletError(
        "limit-exceeded",
        `a stream has at most ${MAX_SUBSCRIPTIONS} subscriptions`,
      );
    }
    this.#channels.set(channel.key, channel);
    if (this.#state === "idle") void this.#run();
    else if (this.#link?.openedAt !== undefined) {
      void this.#request(this.#link, channel);
    }
    const close = (): void => this.#remove(channel);
    return {
      feed,
      next: () => buffer.next(),
      close,
      [Symbol.asyncIterator]: () => ({
        next: () => buffer.next(),
        return: async () => {
          close();
          return { value: undefined, done: true };
        },
      }),
    };
  }

  status(): StreamStatus {
    const now = this.#clock.monotonic();
    return {
      state: this.#state,
      reconnects: Math.max(0, this.#made - 1),
      feeds: [...this.#channels.values()].map((channel) => ({
        feed: channel.feed,
        acknowledged: channel.acknowledged,
        quietMs:
          channel.heardAt === undefined ? undefined : now - channel.heardAt,
        buffered: channel.buffered(),
      })),
    };
  }

  // Every reader gets what is buffered and then the end.
  close(): void {
    if (this.#closed.signal.aborted) return;
    this.#state = "closed";
    this.#closed.abort();
    this.#link?.end("closed here");
    for (const channel of this.#channels.values()) channel.end();
    this.#channels.clear();
  }

  #remove(channel: Channel, error?: GauntletError): void {
    if (this.#channels.get(channel.key) !== channel) return;
    this.#channels.delete(channel.key);
    channel.end(error);
    const link = this.#link;
    if (link === undefined) return;
    if (this.#channels.size === 0) link.end("nothing is subscribed");
    // One that was turned down was never subscribed.
    else if (error === undefined && link.openedAt !== undefined) {
      void this.#send(link, {
        method: "unsubscribe",
        subscription: wireOf(channel.feed),
      });
    }
  }

  async #run(): Promise<void> {
    const { signal } = this.#closed;
    let failures = 0;
    this.#state = "connecting";
    try {
      while (this.#channels.size > 0 && !signal.aborted) {
        this.#state = "connecting";
        (await this.#connections.reserve(1, signal)).settle(1);
        const lasted = await this.#connect();
        if (this.#channels.size === 0 || signal.aborted) break;
        failures = lasted >= HEALTHY_MS ? 1 : failures + 1;
        this.#state = "waiting";
        const wait = backoffMs(BACKOFF, failures, this.#options.prng);
        await this.#clock.sleep(wait, signal);
      }
      if (!signal.aborted) this.#state = "idle";
    } catch (error) {
      if (signal.aborted) return;
      // Nothing above is expected to throw. If it does, the readers hear of it
      // and do not wait for data that will never come.
      const failure = toGauntletError(error);
      this.#log.error("the stream failed", { problem: failure.message });
      for (const channel of this.#channels.values()) channel.end(failure);
      this.close();
    }
  }

  // One connection from its start to its end. Returns how long it was open.
  async #connect(): Promise<number> {
    const now = this.#clock.monotonic();
    let socket: SocketLike;
    try {
      socket = new this.#options.WebSocket(this.#options.url ?? STREAM_URL);
    } catch (error) {
      this.#log.warn("no socket", { problem: messageOf(error) });
      return 0;
    }
    this.#made += 1;
    const over = new AbortController();
    let byServer = false;
    const link: Link = {
      socket,
      over,
      startedAt: now,
      openedAt: undefined,
      heardAt: now,
      pingedAt: now,
      answered: false,
      unanswered: [],
      end: (reason, server = false) => {
        if (over.signal.aborted) return;
        byServer = server;
        this.#log.info("the connection ended", { reason });
        over.abort();
      },
    };
    this.#link = link;
    // A socket that was given up can still deliver. Nothing it says counts.
    const on = (
      type: Parameters<SocketLike["addEventListener"]>[0],
      handle: (event: SocketEvent) => void,
    ): void =>
      socket.addEventListener(type, (event) => {
        if (!over.signal.aborted) handle(event);
      });
    on("open", () => void this.#opened(link));
    on("message", ({ data }) => this.#receive(link, data));
    on("close", ({ code, reason }) => {
      link.end(`closed by the server, ${code ?? 0} ${reason ?? ""}`, true);
    });
    on("error", () => link.end("the socket failed", true));
    try {
      while (!over.signal.aborted) {
        await this.#clock.sleep(TICK_MS, over.signal);
        this.#watch(link);
      }
    } catch (error) {
      if (!over.signal.aborted) throw error;
    }
    this.#link = undefined;
    try {
      socket.close();
    } catch (error) {
      this.#log.debug("close failed", { problem: messageOf(error) });
    }
    this.#strike(link, byServer);
    for (const channel of this.#channels.values()) channel.interrupt();
    if (link.openedAt === undefined) return 0;
    return this.#clock.monotonic() - link.openedAt;
  }

  async #opened(link: Link): Promise<void> {
    const now = this.#clock.monotonic();
    link.openedAt = now;
    link.heardAt = now;
    this.#state = "open";
    // The answer to this shows that the server reads what it is sent, which
    // #strike needs to know.
    await this.#send(link, { method: "ping" });
    // Suspects go last, so that the others get their data in the meantime.
    const channels = [...this.#channels.values()].sort(
      (a, b) => a.strikes - b.strikes,
    );
    for (const channel of channels) await this.#request(link, channel);
  }

  async #request(link: Link, channel: Channel): Promise<void> {
    await this.#send(
      link,
      { method: "subscribe", subscription: wireOf(channel.feed) },
      () => {
        // Removed while it waited for the message budget.
        if (this.#channels.get(channel.key) !== channel) return false;
        if (channel.acknowledged || link.unanswered.includes(channel)) {
          return false;
        }
        link.unanswered.push(channel);
        return true;
      },
    );
  }

  async #send(
    link: Link,
    message: Json,
    wanted: () => boolean = () => true,
  ): Promise<void> {
    try {
      const turn = await this.#messages.reserve(1, link.over.signal);
      const send = !link.over.signal.aborted && wanted();
      turn.settle(send ? 1 : 0);
      if (send) link.socket.send(JSON.stringify(message));
    } catch (error) {
      if (link.over.signal.aborted) return;
      link.end(`send failed: ${messageOf(error)}`);
    }
  }

  #watch(link: Link): void {
    const now = this.#clock.monotonic();
    if (link.openedAt === undefined) {
      if (now - link.startedAt >= OPEN_TIMEOUT_MS) link.end("did not open");
      return;
    }
    if (now - link.heardAt >= DEAD_AFTER_MS) {
      link.end(`nothing came for ${now - link.heardAt}ms`);
      return;
    }
    if (now - Math.max(link.heardAt, link.pingedAt) >= PING_AFTER_MS) {
      link.pingedAt = now;
      void this.#send(link, { method: "ping" });
    }
    for (const channel of this.#channels.values()) {
      const since = Math.max(channel.heardAt ?? 0, link.openedAt);
      if (now - since >= channel.silentAfterMs) channel.silence("quiet");
    }
  }

  #receive(link: Link, data: unknown): void {
    link.heardAt = this.#clock.monotonic();
    if (typeof data !== "string" || data.length > MAX_MESSAGE) {
      link.end("a message that is not text, or too long");
      return;
    }
    try {
      const message = parseJson(data);
      if (!isRecord(message) || typeof message.channel !== "string") {
        throw new GauntletError("corrupt", "a message without a channel");
      }
      this.#dispatch(link, message.channel, message.data);
    } catch (error) {
      // What feed it was for is not known, so every feed may miss something.
      // A new connection marks that on all of them.
      link.end(`unreadable message: ${messageOf(error)}`);
    }
  }

  #dispatch(link: Link, channel: string, data: unknown): void {
    switch (channel) {
      case "pong":
        link.answered = true;
        return;
      case "subscriptionResponse":
        if (isRecord(data) && data.method === "subscribe") {
          this.#acknowledge(link, keyOfWire(data.subscription));
        }
        return;
      case "error":
        this.#refused(link, typeof data === "string" ? data : "");
        return;
    }
    const key = keyOfMessage(channel, data);
    // Messages still come for a moment after an unsubscribe.
    if (key !== undefined) this.#channels.get(key)?.receive(data);
  }

  #acknowledge(link: Link, key: string): void {
    const channel = this.#channels.get(key);
    const at = link.unanswered.findIndex((item) => item.key === key);
    if (at !== -1) link.unanswered.splice(at, 1);
    if (channel === undefined) return;
    channel.acknowledged = true;
    channel.strikes = 0;
  }

  // The errors seen on the live API end with the request, or with only the
  // subscription in it, as JSON.
  #refused(link: Link, text: string): void {
    this.#log.warn("the exchange answered with an error", { text });
    let request: Json;
    try {
      request = parseJson(text.slice(text.indexOf("{")));
    } catch {
      return;
    }
    if (!isRecord(request) || text.startsWith("Already unsubscribed")) return;
    const key = keyOfWire(request.subscription ?? request);
    if (text.startsWith("Already subscribed")) {
      this.#acknowledge(link, key);
      return;
    }
    const channel = this.#channels.get(key);
    if (channel === undefined) return;
    this.#acknowledge(link, key);
    this.#remove(channel, new GauntletError("not-found", text));
  }

  #strike(link: Link, byServer: boolean): void {
    const suspect = link.unanswered[0];
    if (!byServer || !link.answered || suspect === undefined) return;
    suspect.strikes += 1;
    if (suspect.strikes < MAX_STRIKES) return;
    const { type, symbol } = suspect.feed;
    this.#remove(
      suspect,
      new GauntletError(
        "not-found",
        `the exchange hangs up at the subscription to ${type} of ${symbol}`,
      ),
    );
  }
}
