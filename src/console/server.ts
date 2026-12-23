import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import type { Clock } from "../base/clock.ts";
import { decoders as d, decode } from "../base/decode.ts";
import {
  type ErrorCode,
  GauntletError,
  isGauntletError,
  messageOf,
} from "../base/errors.ts";
import { type Json, parseJson } from "../base/json.ts";
import type { Logger } from "../base/log.ts";
import { Access, hostNames, type Refusal } from "./access.ts";
import { Actions } from "./actions.ts";
import { Api } from "./api.ts";
import { type Asset, HTML, loadAssets, PAGES } from "./assets.ts";
import { Feed } from "./feed.ts";
import { GuardDesk } from "./guard-view.ts";
import { safeJson } from "./redact.ts";
import { Studies } from "./research-view.ts";
import { Runs } from "./runs.ts";
import { progressOf, Sources } from "./sources.ts";
import type { Failure, Query } from "./types.ts";

export const MAX_URL = 4096;
export const MAX_BODY = 64 * 1024;
const MAX_HEADER = 16 * 1024;
const MAX_CONNECTIONS = 64;
const MAX_PARAMETERS = 8;

export type Timeouts = {
  // For the headers, for the whole request, and for a connection on which
  // nothing moves.
  readonly headersMs: number;
  readonly requestMs: number;
  readonly idleMs: number;
};
const TIMEOUTS: Timeouts = {
  headersMs: 10_000,
  requestMs: 15_000,
  idleMs: 60_000,
};

const HEADERS: Readonly<Record<string, string>> = {
  // Nothing inline, nothing from elsewhere, no frame around it, and no way
  // from a string to markup or code.
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy":
    "camera=(), geolocation=(), microphone=(), payment=(), usb=()",
  "cache-control": "no-store",
};

const STATUS: Readonly<Partial<Record<ErrorCode, number>>> = {
  "invalid-argument": 400,
  "invalid-config": 400,
  denied: 403,
  "not-found": 404,
  conflict: 409,
  "limit-exceeded": 429,
  unavailable: 503,
  corrupt: 500,
  timeout: 504,
};

export type ConsoleOptions = {
  // Directories to look for journals in.
  readonly states: readonly string[];
  readonly cwd: string;
  readonly host?: string;
  // 0 takes a free one.
  readonly port?: number;
  readonly allowHosts?: readonly string[];
  // Whose name goes on record.
  readonly by: string;
  readonly publicKeys?: readonly string[];
  readonly isDemo?: () => boolean;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly timeouts?: Partial<Timeouts>;
};

export type Console = {
  readonly port: number;
  readonly origin: string;
  // The link to open. The token in it works once.
  readonly link: string;
  close(): Promise<void>;
};

export async function serveConsole(options: ConsoleOptions): Promise<Console> {
  const { clock, logger, by, cwd, host = "127.0.0.1", port = 0 } = options;
  const names = hostNames(host, options.allowHosts ?? []);
  const access = new Access({ clock, names });
  const sources = new Sources({
    roots: options.states,
    cwd,
    clock,
    logger,
    publicKeys: options.publicKeys ?? [],
  });
  const runs = new Runs(sources, clock);
  const stop = new AbortController();
  const { signal } = stop;
  const guard = new GuardDesk({ by, cwd, clock, signal });
  const studies = new Studies(sources.roots, cwd);
  const actions = new Actions({
    ...{ sources, runs, guard, clock, logger, cwd, by, signal },
  });
  const feed = new Feed(sources, clock, logger);
  const api = new Api({
    sources,
    runs,
    guard,
    studies,
    actions,
    clock,
    by,
    isDemo: options.isDemo ?? (() => false),
  });
  const front = new Front({ access, api, feed, logger, assets: loadAssets() });
  const { headersMs, requestMs, idleMs } = { ...TIMEOUTS, ...options.timeouts };
  const server = createServer(
    {
      maxHeaderSize: MAX_HEADER,
      headersTimeout: headersMs,
      requestTimeout: requestMs,
      connectionsCheckingInterval: Math.min(1000, headersMs),
    },
    (request, response) => {
      void front.handle(request, response);
    },
  );
  server.maxConnections = MAX_CONNECTIONS;
  // A page of the feed is never quiet for this long.
  server.setTimeout(idleMs, (socket) => socket.destroy());
  await listen(server, host, port);
  const taken = (server.address() as AddressInfo).port;
  const token = access.begin(taken);
  const shown =
    host === "0.0.0.0" || host === "::"
      ? "127.0.0.1"
      : host.includes(":")
        ? `[${host}]`
        : host;
  const origin = `http://${shown}:${taken}`;
  // The index of a long journal is ready sooner when nobody has asked yet.
  const first = sources.sync().catch((error: unknown) => {
    logger.error("the journals cannot be read", { error });
  });
  return {
    port: taken,
    origin,
    // Behind the #, which a browser never sends to anyone.
    link: `${origin}/#token=${token}`,
    async close() {
      feed.close();
      stop.abort();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await sources.close();
      await first;
    },
  };
}

async function listen(
  server: Server,
  host: string,
  port: number,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", (error) => {
      reject(
        new GauntletError(
          "unavailable",
          `cannot listen on ${host} port ${port}: ${messageOf(error)}`,
          { cause: error },
        ),
      );
    });
    server.listen(port, host, resolve);
  });
}

type Target = { readonly path: string; readonly query: Query };

class Front {
  readonly #access: Access;
  readonly #api: Api;
  readonly #feed: Feed;
  readonly #logger: Logger;
  readonly #assets: ReadonlyMap<string, Asset>;

  constructor(options: {
    readonly access: Access;
    readonly api: Api;
    readonly feed: Feed;
    readonly logger: Logger;
    readonly assets: ReadonlyMap<string, Asset>;
  }) {
    this.#access = options.access;
    this.#api = options.api;
    this.#feed = options.feed;
    this.#logger = options.logger;
    this.#assets = options.assets;
  }

  async handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    for (const [name, value] of Object.entries(HEADERS)) {
      response.setHeader(name, value);
    }
    // A reset of the connection is not an error of the console.
    request.on("error", () => {});
    response.on("error", () => {});
    try {
      await this.#route(request, response);
    } catch (error) {
      this.#fail(response, error);
    }
  }

  async #route(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const { method, headers } = request;
    const wrongHost = this.#access.host(request.rawHeaders);
    if (wrongHost) return this.#refuse(response, wrongHost);
    if (method !== "GET" && method !== "POST") {
      response.setHeader("allow", "GET, POST");
      return send(response, 405, "method", "Only GET and POST");
    }
    const target = targetOf(request.url ?? "");
    if (!target) return send(response, 400, "url", "This is not a good URL");
    const { path, query } = target;
    if (!path.startsWith("/api/")) {
      if (method === "GET") return this.#file(response, path);
      return send(response, 404, "not-found", "There is nothing here");
    }
    const writes = method === "POST";
    const foreign = this.#access.sameOrigin(headers, writes);
    if (foreign) return this.#refuse(response, foreign);
    const route = path.slice("/api/".length);
    if (writes && route === "login") return this.#login(request, response);
    const stranger = this.#access.signedIn(headers);
    if (stranger) return this.#refuse(response, stranger);
    if (route === "feed" && !writes) {
      const last = headers["last-event-id"];
      return this.#feed.serve(
        response,
        typeof last === "string" ? last : undefined,
        () => this.#access.signedIn(headers) === undefined,
      );
    }
    if (writes && route === "logout") {
      await bodyOf(request);
      response.setHeader("set-cookie", this.#access.logout());
      return json(response, 200, { done: "signed out" });
    }
    // It is quiet for as long as the disk is read.
    if (writes && route === "verify") request.socket.setTimeout(0);
    const result = writes
      ? await this.#api.write(route, await bodyOf(request))
      : await this.#api.read(route, query);
    if (result === undefined) {
      return send(response, 404, "not-found", "There is no such route");
    }
    json(response, 200, result);
  }

  async #login(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const body = await bodyOf(request);
    const { token } = decode(d.object({ token: d.string({ max: 200 }) }), body);
    const login = this.#access.login(token);
    if (!login) {
      this.#logger.warn("a sign-in was refused");
      return send(
        response,
        401,
        "signed-out",
        "This link was used before, or it is not from this console. Start the console again for a new one",
      );
    }
    response.setHeader("set-cookie", login.cookie);
    json(response, 200, { pageKey: login.pageKey });
  }

  #file(response: ServerResponse, path: string): void {
    if (path === "/favicon.ico") {
      response.writeHead(204).end();
      return;
    }
    const asset = PAGES.has(path)
      ? { type: "text/html; charset=utf-8", body: HTML }
      : this.#assets.get(path);
    if (!asset) {
      send(response, 404, "not-found", "There is nothing here");
      return;
    }
    response.writeHead(200, {
      "content-type": asset.type,
      "content-length": Buffer.byteLength(asset.body),
    });
    response.end(asset.body);
  }

  #refuse(response: ServerResponse, refusal: Refusal): void {
    const { status, code, error } = refusal;
    if (status !== 401) this.#logger.warn("a request was refused", { code });
    send(response, status, code, error);
  }

  #fail(response: ServerResponse, error: unknown): void {
    if (response.headersSent) {
      response.destroy();
      return;
    }
    // What a module says on purpose is for the person. Anything else is a bug
    // here, and its message can hold anything.
    if (!isGauntletError(error) || STATUS[error.code] === undefined) {
      this.#logger.error("a request failed", { error });
      send(
        response,
        500,
        "internal",
        "Something in the console broke. Its log on the terminal has more",
      );
      return;
    }
    const progress = progressOf(error);
    const failure: Failure = {
      code: progress ? "indexing" : error.code,
      error: error.message,
      ...(progress ? { progress } : {}),
    };
    json(response, STATUS[error.code] ?? 500, failure);
  }
}

// Taken apart here and not with URL, which reads //host/path as another host,
// walks up .. for the caller, and turns a backslash into a slash.
function targetOf(url: string): Target | undefined {
  if (url.length > MAX_URL || !/^\/[!-~]*$/.test(url)) return undefined;
  const mark = url.indexOf("?");
  const path = mark === -1 ? url : url.slice(0, mark);
  if (!/^\/(?:[\w-]+(?:\.[\w-]+)*(?:\/|$))*$/.test(path)) return undefined;
  const parameters = [
    ...new URLSearchParams(mark === -1 ? "" : url.slice(mark + 1)),
  ];
  const query = new Map(parameters);
  if (query.size !== parameters.length || query.size > MAX_PARAMETERS) {
    return undefined;
  }
  return { path, query: Object.fromEntries(query) };
}

async function bodyOf(request: IncomingMessage): Promise<Json> {
  const type = request.headers["content-type"];
  if (type !== "application/json") {
    throw new GauntletError(
      "invalid-argument",
      "a write is sent as application/json",
    );
  }
  const parts: Buffer[] = [];
  let size = 0;
  // Without this a body that is too long takes the connection down, and with
  // it the answer that says so.
  const reading = request.iterator({ destroyOnReturn: false });
  for await (const part of reading as AsyncIterable<Buffer>) {
    size += part.length;
    if (size > MAX_BODY) {
      throw new GauntletError(
        "invalid-argument",
        `a write has at most ${MAX_BODY} bytes`,
      );
    }
    parts.push(part);
  }
  return parseJson(Buffer.concat(parts).toString("utf8"));
}

function json(response: ServerResponse, status: number, value: unknown): void {
  if (response.destroyed) return;
  const body = safeJson(value);
  const { method, complete } = response.req;
  // What is left of a body that nobody reads is not the next request.
  if (method === "POST" && !complete) response.setHeader("connection", "close");
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  response.end(body);
}

function send(
  response: ServerResponse,
  status: number,
  code: string,
  error: string,
): void {
  const failure: Failure = { code, error };
  json(response, status, failure);
}
