import {
  backoffMs,
  type RetryPolicy,
  Semaphore,
  withDeadline,
} from "../base/async.ts";
import type { Clock } from "../base/clock.ts";
import { GauntletError, isGauntletError, messageOf } from "../base/errors.ts";
import { isRecord, type JsonObject } from "../base/json.ts";
import type { Logger } from "../base/log.ts";
import type { Prng } from "../base/prng.ts";
import type { ServerConfig } from "./config.ts";
import { type Connection, connect } from "./connect.ts";
import { type HttpFetch, SESSION_ENDED } from "./http-client.ts";
import type { RequestOptions } from "./peer.ts";
import type { StopWaits } from "./process.ts";
import { ServerFailure } from "./protocol.ts";

export type UpstreamState =
  | "idle"
  | "starting"
  | "ready"
  // Failed, and waits before the next attempt.
  | "resting"
  // Failed several times in a row. Calls are refused without an attempt.
  | "open"
  | "closed";

export type UpstreamOptions = {
  readonly name: string;
  readonly config: ServerConfig;
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly fetch: HttpFetch;
  readonly stop: StopWaits;
  readonly clock: Clock;
  readonly prng: Prng;
  readonly logger: Logger;
  // What the gateway tells the server that its client can do.
  readonly capabilities: JsonObject;
  onRequest(method: string, params: JsonObject): Promise<JsonObject>;
  onListChanged(): void;
  onState(state: UpstreamState): void;
};

const RESTART: RetryPolicy = {
  attempts: Number.POSITIVE_INFINITY,
  baseMs: 200,
  maxMs: 10_000,
  jitter: 0.5,
};
const FAILURES_TO_OPEN = 5;
const OPEN_MS = 30_000;
const HEALTH_TIMEOUT_MS = 5000;

const MAX_PAGES = 100;
export const MAX_ITEMS = 2000;

// One server behind the gateway. It starts when it is first needed. A server
// that ends or stops answering is started again for the next call, later each
// time, and after several failures in a row not at all for a while.
export class Upstream {
  readonly name: string;
  readonly #options: UpstreamOptions;
  readonly #slots: Semaphore;
  #state: UpstreamState = "idle";
  #connection: Promise<Connection> | undefined;
  #live: Connection | undefined;
  #failures = 0;
  #generation = 0;
  // Before this time there is no new attempt.
  #notBefore = 0;
  #lastFailure = "";
  // Aborts what is waiting to start when the gateway closes.
  readonly #closing = new AbortController();
  readonly #stopping = new Set<Promise<void>>();

  constructor(options: UpstreamOptions) {
    this.name = options.name;
    this.#options = options;
    this.#slots = new Semaphore(options.config.maxConcurrent);
  }

  get state(): UpstreamState {
    return this.#state;
  }

  get lastFailure(): string {
    return this.#lastFailure;
  }

  // Throws when a call would be refused without an attempt, so that the
  // caller knows before it charges anything.
  checkOpen(): void {
    if (this.#state === "closed") throw this.#closedError();
    if (this.#state !== "open") return;
    const wait = this.#notBefore - this.#options.clock.monotonic();
    if (wait <= 0) return;
    throw new GauntletError(
      "unavailable",
      // Not why: that can be a text of the server.
      `${this.name} failed ${this.#failures} times in a row. The next attempt is in ${Math.ceil(wait / 1000)} s`,
    );
  }

  // Goes up each time the server is started.
  get generation(): number {
    return this.#generation;
  }

  // onSend runs when the server may have the request. Until then a failure
  // means that nothing ran.
  async request(
    method: string,
    params: JsonObject,
    options: RequestOptions & {
      // The start of the server that the caller knows the tools of. After
      // another one the tools can be others.
      readonly generation?: number;
    },
  ): Promise<JsonObject> {
    const { clock } = this.#options;
    const deadline = clock.monotonic() + options.timeoutMs;
    const release = await withDeadline(
      clock,
      options.timeoutMs,
      options.signal,
      (signal) => this.#slots.acquire(signal),
    );
    try {
      const connection = await withDeadline(
        clock,
        Math.max(1, deadline - clock.monotonic()),
        options.signal,
        (signal) => this.#connect(signal),
      );
      if ((options.generation ?? this.#generation) !== this.#generation) {
        throw new GauntletError(
          "unavailable",
          `${this.name} was started again in the meantime`,
        );
      }
      const left = Math.max(1, deadline - clock.monotonic());
      try {
        const result = await connection.request(method, params, {
          ...options,
          timeoutMs: left,
        });
        this.#answered(connection);
        return result;
      } catch (error) {
        if (isGauntletError(error, "timeout")) this.#examine(connection);
        // An error the server sent is an answer all the same.
        if (error instanceof ServerFailure) this.#answered(connection);
        if ("url" in this.#options.config) this.#unreached(connection, error);
        throw error;
      }
    } finally {
      release();
    }
  }

  // Every page of tools/list and its like. A server that never stops giving
  // out cursors is cut off.
  async list(method: string, field: string): Promise<readonly JsonObject[]> {
    const items: JsonObject[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const result = await this.request(
        method,
        cursor === undefined ? {} : { cursor },
        { timeoutMs: this.#options.config.startTimeout },
      );
      const found = result[field];
      if (!Array.isArray(found)) {
        throw new GauntletError(
          "unavailable",
          `${this.name} answered ${method} without ${field}`,
        );
      }
      for (const item of found) {
        if (isRecord(item)) items.push(item as JsonObject);
      }
      if (items.length > MAX_ITEMS) {
        throw new GauntletError(
          "limit-exceeded",
          `${this.name} lists more than ${MAX_ITEMS} ${field}`,
        );
      }
      const { nextCursor } = result;
      if (typeof nextCursor !== "string") return items;
      if (seen.has(nextCursor)) break;
      seen.add(nextCursor);
      cursor = nextCursor;
    }
    throw new GauntletError(
      "unavailable",
      `${this.name} answers ${method} with pages that do not end`,
    );
  }

  async supports(capability: string): Promise<boolean> {
    const { capabilities } = await this.#connect(undefined);
    return isRecord(capabilities[capability]);
  }

  async close(): Promise<void> {
    this.#setState("closed");
    this.#closing.abort();
    const pending = this.#connection;
    this.#connection = undefined;
    if (pending) this.#stop(await pending.catch(() => undefined));
    await Promise.all(this.#stopping);
  }

  async #connect(signal: AbortSignal | undefined): Promise<Connection> {
    if (this.#connection) return await this.#connection;
    this.checkOpen();
    const { clock } = this.#options;
    const wait = this.#notBefore - clock.monotonic();
    if (wait > 0) await clock.sleep(wait, signal ?? this.#closing.signal);
    if (this.#state === "closed") throw this.#closedError();
    // Others waited as well, and the first of them starts it for all.
    this.#connection ??= this.#start();
    return await this.#connection;
  }

  async #start(): Promise<Connection> {
    this.#setState("starting");
    const { config, logger } = this.#options;
    let mine: Connection | undefined;
    try {
      mine = await connect({
        ...this.#options,
        signal: this.#closing.signal,
        timeoutMs: config.startTimeout,
        onEnd: (reason) => {
          // One that was already given up on says nothing about the next.
          if (mine === undefined || this.#live !== mine) return;
          logger.warn("a server ended", { server: this.name, reason });
          this.#drop(mine, reason);
        },
      });
      if (this.#state === "closed") {
        this.#stop(mine);
        throw this.#closedError();
      }
      this.#live = mine;
      this.#generation += 1;
      this.#setState("ready");
      logger.info("a server is ready", {
        server: this.name,
        protocol: mine.version,
      });
      return mine;
    } catch (error) {
      this.#connection = undefined;
      if (this.#state !== "closed") this.#fail(messageOf(error));
      throw error;
    }
  }

  #answered(connection: Connection): void {
    this.#failures = 0;
    if (this.#live === connection) this.#setState("ready");
  }

  // Over HTTP nothing tells that the server is gone but the requests that
  // fail. The others that are open may still get their answers, so they are
  // left alone unless the server forgot the whole session.
  #unreached(connection: Connection, error: unknown): void {
    if (!isGauntletError(error, "unavailable")) return;
    if (this.#live !== connection) return;
    if (error.details.kind === SESSION_ENDED) {
      this.#drop(connection, messageOf(error));
      return;
    }
    this.#failures += 1;
    this.#lastFailure = messageOf(error);
    if (this.#failures < FAILURES_TO_OPEN) return;
    this.#notBefore = this.#options.clock.monotonic() + OPEN_MS;
    this.#setState("open");
  }

  // After a call that took too long: is it the call, or the server? One that
  // does not answer a ping either is replaced.
  #examine(connection: Connection): void {
    if (this.#live !== connection) return;
    connection.ping(HEALTH_TIMEOUT_MS).catch((error: unknown) => {
      if (!isGauntletError(error, "timeout") || this.#live !== connection) {
        return;
      }
      this.#options.logger.warn("a server stopped answering", {
        server: this.name,
      });
      connection.abandon();
      this.#drop(connection, "it stopped answering");
    });
  }

  #drop(connection: Connection, reason: string): void {
    this.#live = undefined;
    this.#connection = undefined;
    this.#stop(connection);
    if (this.#state !== "closed") this.#fail(reason);
  }

  #stop(connection: Connection | undefined): void {
    if (!connection) return;
    const stopping = connection
      .close()
      .catch(() => {})
      .finally(() => this.#stopping.delete(stopping));
    this.#stopping.add(stopping);
  }

  #fail(reason: string): void {
    this.#failures += 1;
    this.#lastFailure = reason;
    const { clock, prng } = this.#options;
    const open = this.#failures >= FAILURES_TO_OPEN;
    this.#notBefore =
      clock.monotonic() +
      (open ? OPEN_MS : backoffMs(RESTART, this.#failures, prng));
    this.#setState(open ? "open" : "resting");
  }

  #setState(state: UpstreamState): void {
    if (this.#state === "closed" || this.#state === state) return;
    this.#state = state;
    this.#options.onState(state);
  }

  #closedError(): GauntletError {
    return new GauntletError("unavailable", "the gateway is closing");
  }
}
