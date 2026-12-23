import { type Deferred, deferred, Semaphore } from "../base/async.ts";
import { GauntletError, isGauntletError } from "../base/errors.ts";
import { digest, isRecord, type JsonObject } from "../base/json.ts";
import { parseTraceparent } from "../base/trace.ts";
import type { CatalogTool } from "./catalog.ts";
import { clientFeature } from "./features.ts";
import type { Gateway } from "./gateway.ts";
import { cleanOutbound, deliver } from "./outbound.ts";
import { isListMethod } from "./passage.ts";
import {
  ERROR,
  type Era,
  idKey,
  LATEST_LEGACY,
  LEGACY,
  META,
  type Message,
  MODERN,
  objectAt,
  type ParsedMessage,
  type RequestId,
  type RpcError,
  RpcFailure,
  readId,
  ServerFailure,
  toRpcError,
} from "./protocol.ts";
import type { Retry } from "./sent.ts";
import type { Session } from "./session.ts";

export type FrontOptions = {
  readonly gateway: Gateway;
  readonly session: Session;
  // Sends what is not the answer to a request, and may leave it out when the
  // client is not reading.
  notify(message: Message): void;
};

// Sends what belongs to one request before its answer.
export type Out = (message: Message) => void;

const SERVER = { name: "gauntlet-guard", version: "1" };
const PAGE = 200;
const MAX_RUNNING = 64;
// Requests that were read and have no answer yet. Reading does not stop when
// this many are open, since a cancellation or an answer can be next.
const MAX_OPEN = 4096;
const MAX_ASKED = 64;
const ASK_TIMEOUT_MS = 10 * 60_000;

type Request = {
  readonly id: RequestId;
  readonly method: string;
  readonly params: JsonObject;
  readonly signal: AbortSignal;
  readonly out: Out;
};

// The server side of the protocol for one client. It knows both ways in: the
// handshake of the older revisions, and requests that say for themselves
// which revision they are in.
export class Front {
  readonly #options: FrontOptions;
  readonly #open = new Map<string, AbortController>();
  readonly #slots = new Semaphore(MAX_RUNNING);
  readonly #asked = new Map<RequestId, Deferred<JsonObject>>();
  readonly #stop: () => void;
  #nextAsk = 1;
  #initialized = false;
  // Modern streams that want to hear of a changed list.
  readonly #subscribers = new Map<string, Out>();

  constructor(options: FrontOptions) {
    this.#options = options;
    this.#stop = options.gateway.onToolsChanged(() => this.#toolsChanged());
  }

  // The answer, or undefined when there is none: for a notification, an
  // answer to us, and a request that was cancelled. sent is awaited before the
  // request gives up its place, so a client that does not read its answers
  // cannot have more than so many of them made.
  async handle(
    parsed: ParsedMessage,
    out: Out,
    sent: (answer: Message) => Promise<void>,
  ): Promise<void> {
    if (!parsed.ok) {
      await sent({ kind: "error", id: parsed.id, error: parsed.error });
      return;
    }
    const { message } = parsed;
    switch (message.kind) {
      case "notification":
        this.#notified(message.method, message.params);
        return;
      case "result":
        this.#asked.get(message.id)?.resolve(message.result);
        return;
      case "error":
        if (message.id !== null) {
          this.#asked
            .get(message.id)
            ?.reject(new RpcFailure(message.error.code, message.error.message));
        }
        return;
      case "request":
        await this.#request(message, out, sent);
    }
  }

  // Nobody reads the answers any more.
  close(): void {
    this.#stop();
    for (const controller of this.#open.values()) controller.abort();
    const gone = new GauntletError("unavailable", "the client is gone");
    for (const waiting of this.#asked.values()) waiting.reject(gone);
    delete this.#options.session.ask;
  }

  async #request(
    message: Extract<Message, { kind: "request" }>,
    out: Out,
    sent: (answer: Message) => Promise<void>,
  ): Promise<void> {
    const { id, method, params } = message;
    const fail = (code: number, text: string): Promise<void> =>
      sent({ kind: "error", id, error: { code, message: text } });
    const key = idKey(id);
    if (this.#open.has(key)) {
      // Two answers with one id: the client could take one for the other.
      return fail(ERROR.invalidRequest, "A request with this id is open");
    }
    if (this.#open.size >= MAX_OPEN) {
      return fail(ERROR.busy, "Too many requests are open");
    }
    const controller = new AbortController();
    const { signal } = controller;
    this.#open.set(key, controller);
    // A ping has to be answered while everything else is stuck, and a stream
    // of notifications stays open.
    const waits = !["ping", "subscriptions/listen"].includes(method);
    let release: (() => void) | undefined;
    try {
      if (waits) release = await this.#slots.acquire(signal);
      let answer: Message;
      try {
        const request = { id, method, params, signal, out };
        const result = await this.#dispatch(request);
        answer = { kind: "result", id, result };
      } catch (error) {
        if (signal.aborted) return;
        if (!(error instanceof RpcFailure) && !isGauntletError(error)) {
          this.#options.gateway.logger.error("a request failed", { error });
        }
        answer = { kind: "error", id, error: this.#shown(error) };
      }
      if (!signal.aborted) await sent(answer);
    } catch (error) {
      if (!signal.aborted && !isGauntletError(error)) throw error;
    } finally {
      release?.();
      this.#open.delete(key);
      this.#subscribers.delete(key);
    }
  }

  // The text can be the server's, whatever way the error took here. data is
  // never the server's: it is dropped where a message is read.
  #shown(error: unknown): RpcError {
    const { gateway, session } = this.#options;
    const rules = { ...gateway.config.results, patterns: [] };
    const { message, ...rest } = toRpcError(error);
    const { value } = cleanOutbound("error", { message }, rules);
    const clean = { ...rest, message: String(value.message) };
    if (!(error instanceof ServerFailure)) return clean;
    try {
      const { data } = deliver(session, "error", value).value;
      return data === undefined ? clean : { ...clean, data };
    } catch (failure) {
      return toRpcError(failure);
    }
  }

  async #dispatch(request: Request): Promise<JsonObject> {
    const { method, params } = request;
    const meta = objectAt(params, "_meta");
    if (Object.hasOwn(meta, META.version) || method === "server/discover") {
      checkModern(meta);
      const result = await this.#modern(request, meta);
      return { resultType: "complete", ...result };
    }
    if (method === "initialize") return this.#initialize(params);
    if (method === "ping") return {};
    if (!this.#initialized) {
      throw new RpcFailure(
        ERROR.invalidRequest,
        `Send initialize first, or name the protocol version in _meta`,
      );
    }
    if (method === "logging/setLevel") return {};
    const result = await this.#common(request, meta, "legacy");
    if (result.resultType === "input_required") {
      throw new RpcFailure(
        ERROR.internal,
        "The server asks for input in a way this client does not know",
      );
    }
    return result;
  }

  #initialize(params: JsonObject): JsonObject {
    const { session, gateway } = this.#options;
    const { protocolVersion } = params;
    const wanted = LEGACY.find((version) => version === protocolVersion);
    this.#initialized = true;
    session.client = nameOf(params.clientInfo);
    const capabilities = objectAt(params, "capabilities");
    const { passThrough } = gateway.config;
    const able = (["sampling", "elicitation", "roots"] as const).some(
      (kind) => passThrough[kind] && isRecord(capabilities[kind]),
    );
    if (able) {
      session.ask = (method, asked) => {
        const kind = clientFeature(method);
        if (kind === undefined || !isRecord(capabilities[kind])) {
          throw new RpcFailure(ERROR.methodNotFound, "The client cannot do it");
        }
        return this.#ask(method, asked);
      };
    }
    return {
      protocolVersion: wanted ?? LATEST_LEGACY,
      capabilities: this.#capabilities(),
      serverInfo: SERVER,
    };
  }

  #capabilities(): JsonObject {
    const { passage } = this.#options.gateway;
    return {
      tools: { listChanged: true },
      ...(passage.allows("resources") ? { resources: {} } : {}),
      ...(passage.allows("prompts") ? { prompts: {} } : {}),
      logging: {},
    };
  }

  async #modern(request: Request, meta: JsonObject): Promise<JsonObject> {
    const { method } = request;
    this.#options.session.client = nameOf(meta[META.clientInfo]);
    // Asked again each time: what may be called changes with an approval.
    const cache = { ttlMs: 0, cacheScope: "private" };
    if (method === "server/discover") {
      const { logging: _none, ...capabilities } = this.#capabilities();
      return {
        supportedVersions: [MODERN, ...LEGACY],
        capabilities,
        ...cache,
        _meta: { [META.serverInfo]: SERVER },
      };
    }
    if (method === "subscriptions/listen") return this.#listen(request);
    const result = await this.#common(request, meta, "modern");
    if (result.resultType === "input_required") {
      this.#checkInput(result, objectAt(meta, META.clientCapabilities));
    }
    const lists = method.endsWith("/list") || method === "resources/read";
    return lists ? { ...result, ...cache } : result;
  }

  async #common(
    request: Request,
    meta: JsonObject,
    era: Era,
  ): Promise<JsonObject> {
    const { method, params, signal } = request;
    const { gateway, session } = this.#options;
    const { passage } = gateway;
    if (method === "tools/list") return this.#tools(params, era);
    if (method === "tools/call") return this.#call(request, meta, era);
    if (method === "resources/read") {
      const retry = retryOf(params, era);
      return passage.read(session, params, { signal, retry });
    }
    if (method === "prompts/get") {
      const retry = retryOf(params, era);
      return passage.prompt(session, params, { signal, retry });
    }
    if (isListMethod(method)) return passage.list(session, method);
    throw new RpcFailure(
      ERROR.methodNotFound,
      `Method not found: ${method.slice(0, 64)}`,
    );
  }

  async #tools(params: JsonObject, era: Era): Promise<JsonObject> {
    const tools = await this.#options.gateway.tools();
    // The cursor names the list it is a place in. In another list the same
    // place would leave out a tool or show one twice.
    const list = digest(tools.map((tool) => tool.digest)).slice(0, 16);
    let from = 0;
    if (params.cursor !== undefined) {
      const [at = "", of] = String(params.cursor).split(".");
      from = /^\d{1,6}$/.test(at) ? Number(at) : 0;
      if (from === 0 || of !== list) {
        throw new RpcFailure(ERROR.invalidParams, "Invalid cursor");
      }
    }
    const next = from + PAGE;
    const page = {
      tools: tools.slice(from, next).map((tool) => shownTo(era, tool)),
      ...(next < tools.length ? { nextCursor: `${next}.${list}` } : {}),
    };
    // Observing shows tools that nobody approved.
    const vouched = tools.every((tool) => tool.pin === "approved");
    return deliver(this.#options.session, "tools/list", page, vouched).value;
  }

  async #call(
    { params, signal, out }: Request,
    meta: JsonObject,
    era: Era,
  ): Promise<JsonObject> {
    const { gateway, session } = this.#options;
    const { name, arguments: args } = params;
    if (typeof name !== "string") {
      throw new RpcFailure(ERROR.invalidParams, "name must be a string");
    }
    const token = readId(meta.progressToken);
    const { traceparent } = meta;
    const parent =
      typeof traceparent === "string"
        ? parseTraceparent(traceparent)
        : undefined;
    const { result } = await gateway.pipeline.call(session, name, args, {
      signal,
      retry: retryOf(params, era),
      ...(parent ? { parent } : {}),
      ...(token === null
        ? {}
        : {
            onProgress: (progress) => {
              out({
                kind: "notification",
                method: "notifications/progress",
                params: { ...progress, progressToken: token },
              });
            },
          }),
    });
    if (era === "modern") return result;
    const { structuredContent, ...rest } = result;
    // Only an object is allowed here before the revision of 2026-07-28.
    return isRecord(structuredContent)
      ? { ...rest, structuredContent: structuredContent as JsonObject }
      : rest;
  }

  // What the server asks for between the rounds of one request.
  #checkInput(result: JsonObject, capabilities: JsonObject): void {
    const { passThrough } = this.#options.gateway.config;
    for (const asked of Object.values(objectAt(result, "inputRequests"))) {
      const method = isRecord(asked) ? String(asked.method) : "";
      const kind = clientFeature(method);
      if (kind === undefined || !passThrough[kind]) {
        throw new RpcFailure(
          ERROR.refused,
          "gauntlet: the server asked for something that is not allowed",
        );
      }
      if (!isRecord(capabilities[kind])) {
        throw new RpcFailure(ERROR.internal, `The client has no ${kind}`);
      }
    }
  }

  // Stays open until the client ends it.
  async #listen({ id, params, signal, out }: Request): Promise<JsonObject> {
    const wanted = objectAt(params, "notifications").toolsListChanged === true;
    const _meta = { [META.subscription]: id };
    if (wanted) this.#subscribers.set(idKey(id), out);
    out({
      kind: "notification",
      method: "notifications/subscriptions/acknowledged",
      params: { notifications: { toolsListChanged: wanted }, _meta },
    });
    await new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    return { _meta };
  }

  #toolsChanged(): void {
    const method = "notifications/tools/list_changed";
    if (this.#initialized) {
      this.#options.notify({ kind: "notification", method, params: {} });
    }
    for (const [key, out] of this.#subscribers) {
      const at = key.indexOf(":");
      const text = key.slice(at + 1);
      const id = key.startsWith("number") ? Number(text) : text;
      const params = { _meta: { [META.subscription]: id } };
      out({ kind: "notification", method, params });
    }
  }

  #notified(method: string, params: JsonObject): void {
    if (method !== "notifications/cancelled") return;
    const id = readId(params.requestId);
    if (id !== null) this.#open.get(idKey(id))?.abort();
  }

  async #ask(method: string, params: JsonObject): Promise<JsonObject> {
    if (this.#asked.size >= MAX_ASKED) {
      throw new RpcFailure(ERROR.busy, "Too many requests to the client");
    }
    const id = `guard-${this.#nextAsk}`;
    this.#nextAsk += 1;
    const answer = deferred<JsonObject>();
    this.#asked.set(id, answer);
    const timer = new AbortController();
    this.#options.gateway.clock.sleep(ASK_TIMEOUT_MS, timer.signal).then(
      () => answer.reject(new GauntletError("timeout", "no answer")),
      () => {},
    );
    try {
      this.#options.notify({ kind: "request", id, method, params });
      return await answer.promise;
    } finally {
      timer.abort();
      this.#asked.delete(id);
    }
  }
}

// What a client sends along when it makes a request again with what the
// server asked for.
function retryOf(params: JsonObject, era: Era): Retry {
  if (era === "legacy") return {};
  const { inputResponses, requestState } = params;
  return {
    ...(isRecord(inputResponses)
      ? { inputResponses: inputResponses as JsonObject }
      : {}),
    ...(typeof requestState === "string" ? { requestState } : {}),
  };
}

function checkModern(meta: JsonObject): void {
  const version = meta[META.version];
  if (typeof version !== "string") {
    throw new RpcFailure(ERROR.invalidParams, `_meta lacks ${META.version}`);
  }
  if (version !== MODERN) {
    throw new RpcFailure(
      ERROR.unsupportedVersion,
      "Unsupported protocol version",
      { supported: [MODERN, ...LEGACY], requested: version.slice(0, 64) },
    );
  }
  if (!isRecord(meta[META.clientCapabilities])) {
    throw new RpcFailure(
      ERROR.invalidParams,
      `_meta lacks ${META.clientCapabilities}`,
    );
  }
}

function shownTo(era: Era, tool: CatalogTool): JsonObject {
  const { outputSchema, ...rest } = tool.shown;
  // Before the revision of 2026-07-28 it had to describe an object.
  const fits =
    era === "modern" || objectAt(tool.shown, "outputSchema").type === "object";
  return outputSchema !== undefined && fits ? { ...rest, outputSchema } : rest;
}

function nameOf(info: unknown): string {
  const name = isRecord(info) ? info.name : undefined;
  return typeof name === "string" ? name.slice(0, 128) : "unknown";
}
