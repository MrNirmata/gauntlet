import { withDeadline } from "../base/async.ts";
import type { Clock } from "../base/clock.ts";
import { GauntletError, isGauntletError } from "../base/errors.ts";
import type { Json, JsonObject } from "../base/json.ts";
import {
  ERROR,
  type Message,
  type RequestId,
  ServerFailure,
  toRpcError,
} from "./protocol.ts";

export type SendOptions = {
  // Aborts when nobody waits for the answer any more.
  readonly signal: AbortSignal;
};

// How messages reach a server. Over a pipe, send resolves when the message is
// written. Over HTTP, it resolves when the response to that one message has
// ended, and everything in it went to onMessage before.
export type Channel = {
  readonly answersInSend: boolean;
  send(message: Message, options: SendOptions): Promise<void>;
  close(): Promise<void>;
};

export type Progress = {
  readonly progress: number;
  readonly total?: number;
  readonly message?: string;
};

export type RequestOptions = {
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  onProgress?(progress: Progress): void;
  // Runs at the moment from which on the server may have the request.
  onSend?(): void;
  // For a request that is a stream of notifications and may stay open.
  readonly endless?: boolean;
};

export type PeerOptions = {
  readonly channel: Channel;
  readonly clock: Clock;
  onRequest(method: string, params: JsonObject): Promise<JsonObject>;
  onNotification(method: string, params: JsonObject): void;
};

type Waiting = {
  settle(outcome: JsonObject | Error): void;
  onProgress: ((progress: Progress) => void) | undefined;
  lastProgress: number;
};

const MAX_SERVER_REQUESTS = 32;
const MAX_LOST = 64;

// The client's half of JSON-RPC. Ids are its own and never the ones of the
// client behind the gateway, so two clients cannot meet in one id, and a
// server cannot answer a request it was not sent.
export class Peer {
  readonly #options: PeerOptions;
  readonly #waiting = new Map<RequestId, Waiting>();
  // For each answer that arrived and could not be read: the requests it may
  // belong to.
  readonly #lost: { readonly suspects: Set<RequestId>; error: Error }[] = [];
  #nextId = 1;
  #serverRequests = 0;
  #failure: GauntletError | undefined;

  constructor(options: PeerOptions) {
    this.#options = options;
  }

  get failed(): boolean {
    return this.#failure !== undefined;
  }

  async request(
    method: string,
    params: JsonObject,
    options: RequestOptions,
  ): Promise<JsonObject> {
    if (this.#failure) throw this.#failure;
    const { channel, clock } = this.#options;
    const id = this.#nextId;
    this.#nextId += 1;
    const run = async (signal: AbortSignal): Promise<JsonObject> => {
      const answer = new Promise<JsonObject>((resolve, reject) => {
        this.#waiting.set(id, {
          settle: (outcome) => {
            this.#forget(id);
            if (outcome instanceof Error) reject(outcome);
            else resolve(outcome);
          },
          onProgress: options.onProgress,
          lastProgress: Number.NEGATIVE_INFINITY,
        });
      });
      answer.catch(() => {});
      options.onSend?.();
      const message: Message = {
        kind: "request",
        id,
        method,
        params: options.onProgress ? withProgress(params, id) : params,
      };
      await channel.send(message, { signal });
      if (channel.answersInSend) {
        // The response is over. If the answer was not in it, there is none.
        this.#waiting
          .get(id)
          ?.settle(
            new GauntletError("unavailable", "the server did not answer"),
          );
      }
      return await answer;
    };
    try {
      if (options.endless) {
        return await run(options.signal ?? new AbortController().signal);
      }
      return await withDeadline(clock, options.timeoutMs, options.signal, run);
    } catch (error) {
      const left =
        isGauntletError(error, "timeout") ||
        isGauntletError(error, "cancelled");
      if (left && method !== "initialize") this.#cancel(id, error);
      throw error;
    } finally {
      this.#forget(id);
    }
  }

  async notify(method: string, params: JsonObject): Promise<void> {
    if (this.#failure) return;
    await this.#options.channel.send(
      { kind: "notification", method, params },
      { signal: new AbortController().signal },
    );
  }

  receive(message: Message): void {
    switch (message.kind) {
      case "result":
        // An id nobody waits for is late, or made up.
        this.#waiting.get(message.id)?.settle(message.result);
        return;
      case "error": {
        const { error } = message;
        const failure = new ServerFailure(error.code, error.message);
        if (message.id !== null) {
          this.#waiting.get(message.id)?.settle(failure);
          return;
        }
        this.lost(failure);
        return;
      }
      case "notification":
        if (message.method === "notifications/progress") {
          this.#progress(message.params);
        } else {
          this.#options.onNotification(message.method, message.params);
        }
        return;
      case "request":
        void this.#answer(message.id, message.method, message.params);
    }
  }

  // An answer came that names no request, or that was dropped unread. Once the
  // other requests that were open have theirs, it is known whose it was.
  lost(error: Error): void {
    if (this.#waiting.size === 0) return;
    if (this.#lost.length >= MAX_LOST) this.#lost.shift();
    this.#lost.push({ suspects: new Set(this.#waiting.keys()), error });
    this.#settleLost();
  }

  // The connection is gone, and with it every answer.
  fail(error: GauntletError): void {
    this.#failure ??= error;
    for (const waiting of [...this.#waiting.values()]) {
      waiting.settle(this.#failure);
    }
  }

  #forget(id: RequestId): void {
    if (!this.#waiting.delete(id)) return;
    for (const { suspects } of this.#lost) suspects.delete(id);
    this.#settleLost();
  }

  #settleLost(): void {
    for (const lost of [...this.#lost]) {
      if (lost.suspects.size > 1) continue;
      const index = this.#lost.indexOf(lost);
      if (index === -1) continue;
      this.#lost.splice(index, 1);
      for (const id of lost.suspects) this.#waiting.get(id)?.settle(lost.error);
    }
  }

  #cancel(id: number, error: unknown): void {
    const reason = isGauntletError(error, "timeout")
      ? "it took too long"
      : "the client cancelled it";
    this.notify("notifications/cancelled", { requestId: id, reason }).catch(
      () => {},
    );
  }

  #progress(params: JsonObject): void {
    const { progressToken, progress, total, message } = params;
    const waiting =
      typeof progressToken === "number"
        ? this.#waiting.get(progressToken)
        : undefined;
    if (!waiting?.onProgress || typeof progress !== "number") return;
    // It has to go up. A server that sends the same value without end would
    // otherwise be passed on without end.
    if (progress <= waiting.lastProgress) return;
    waiting.lastProgress = progress;
    waiting.onProgress({
      progress,
      ...(typeof total === "number" ? { total } : {}),
      ...(typeof message === "string" ? { message } : {}),
    });
  }

  async #answer(
    id: RequestId,
    method: string,
    params: JsonObject,
  ): Promise<void> {
    let reply: Message;
    if (this.#serverRequests >= MAX_SERVER_REQUESTS) {
      reply = {
        kind: "error",
        id,
        error: { code: ERROR.busy, message: "Too many requests at once" },
      };
    } else {
      this.#serverRequests += 1;
      try {
        const result = await this.#options.onRequest(method, params);
        reply = { kind: "result", id, result };
      } catch (error) {
        reply = { kind: "error", id, error: toRpcError(error) };
      } finally {
        this.#serverRequests -= 1;
      }
    }
    await this.#options.channel
      .send(reply, { signal: new AbortController().signal })
      .catch(() => {});
  }
}

function withProgress(params: JsonObject, token: number): JsonObject {
  const { _meta } = params;
  const meta: Readonly<Record<string, Json>> =
    typeof _meta === "object" && _meta !== null && !Array.isArray(_meta)
      ? (_meta as JsonObject)
      : {};
  return { ...params, _meta: { ...meta, progressToken: token } };
}
