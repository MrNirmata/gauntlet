import { createHash, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { deferred } from "../base/async.ts";
import { GauntletError } from "../base/errors.ts";
import { isRecord, type JsonObject } from "../base/json.ts";
import { METRICS_CONTENT_TYPE } from "../base/metrics.ts";
import { Front } from "./front.ts";
import type { Gateway } from "./gateway.ts";
import {
  headerValue,
  mirroredParams,
  paramHeaders,
  readHeaderValue,
} from "./http-client.ts";
import {
  ERROR,
  encodeMessage,
  LEGACY,
  META,
  type Message,
  MODERN,
  objectAt,
  type ParsedMessage,
  parseMessage,
} from "./protocol.ts";

export type HttpFront = {
  readonly url: string;
  close(): Promise<void>;
};

type LegacySession = {
  readonly id: string;
  readonly principal: string;
  readonly front: Front;
  // The stream the client opened with GET.
  stream: ServerResponse | undefined;
  lastUsed: number;
  open: number;
};

const PATH = "/mcp";
const MAX_BODY = 16 * 1024 * 1024;
const MAX_SESSIONS = 1000;
const MAX_CONNECTIONS = 2000;
const IDLE_MS = 30 * 60_000;
const SWEEP_MS = 60_000;
const KEEP_ALIVE_MS = 15_000;
// What a client may leave unread on a stream before notifications are left
// out.
const MAX_UNREAD = 1024 * 1024;
const LOOPBACK = ["127.0.0.1", "::1", "localhost"];

// Refused before anything of the message was looked at.
class HttpRefusal extends Error {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;

  constructor(
    status: number,
    message: string,
    headers: Readonly<Record<string, string>> = {},
  ) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

export async function serveHttp(
  gateway: Gateway,
  options: { readonly open?: boolean } = {},
): Promise<HttpFront> {
  const { host, port, tokens } = gateway.config.http;
  if (Object.keys(tokens).length === 0) {
    if (!options.open) {
      throw new GauntletError(
        "invalid-config",
        "http.tokens is empty, so nobody could connect. Add a token, or pass --no-auth to let every process of this machine in",
      );
    }
    if (!LOOPBACK.includes(host)) {
      throw new GauntletError(
        "invalid-config",
        `--no-auth works on a loopback address only, and http.host is ${host}`,
      );
    }
  }
  const front = new HttpServer(gateway);
  const server = createServer(
    // A client that sends its headers a byte at a time holds a connection.
    { headersTimeout: 10_000, requestTimeout: 60_000, maxHeaderSize: 32_768 },
    (request, response) => void front.serve(request, response),
  );
  server.maxConnections = MAX_CONNECTIONS;
  await listen(server, host, port);
  const { port: bound } = server.address() as AddressInfo;
  front.bind(host, bound);
  const name = host.includes(":") ? `[${host}]` : host;
  return {
    url: `http://${name}:${bound}${PATH}`,
    async close() {
      front.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

function listen(server: Server, host: string, port: number): Promise<void> {
  const ready = deferred<void>();
  server.once("error", (error) => {
    ready.reject(
      new GauntletError("unavailable", `cannot listen on ${host}:${port}`, {
        cause: error,
      }),
    );
  });
  server.listen(port, host, () => ready.resolve());
  return ready.promise;
}

class HttpServer {
  readonly #gateway: Gateway;
  readonly #tokens: readonly { readonly name: string; readonly hash: Buffer }[];
  readonly #sessions = new Map<string, LegacySession>();
  readonly #stopped = new AbortController();
  #hosts: ReadonlySet<string> = new Set();

  constructor(gateway: Gateway) {
    this.#gateway = gateway;
    this.#tokens = Object.entries(gateway.config.http.tokens).map(
      ([name, token]) => ({ name, hash: hashOf(token) }),
    );
    void this.#sweep();
  }

  bind(host: string, port: number): void {
    const names = [
      host,
      ...(LOOPBACK.includes(host) ? LOOPBACK : []),
      ...this.#gateway.config.http.hosts,
    ];
    this.#hosts = new Set(
      names.flatMap((name) => {
        const written = name.includes(":") ? `[${name}]` : name;
        return [written.toLowerCase(), `${written}:${port}`.toLowerCase()];
      }),
    );
  }

  close(): void {
    this.#stopped.abort();
    for (const session of this.#sessions.values()) this.#end(session);
  }

  async serve(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    response.on("error", () => {});
    try {
      this.#checkOrigin(request);
      const principal = this.#authenticate(request);
      const path = (request.url ?? "").split("?")[0];
      if (path === "/metrics" && request.method === "GET") {
        response.writeHead(200, { "content-type": METRICS_CONTENT_TYPE });
        response.end(this.#gateway.telemetry.registry.expose());
        return;
      }
      if (path !== PATH) throw new HttpRefusal(404, "Not found");
      switch (request.method) {
        case "POST":
          await this.#post(request, response, principal);
          return;
        case "GET":
          this.#stream(request, response, principal);
          return;
        case "DELETE":
          this.#end(this.#session(request, principal));
          response.writeHead(204).end();
          return;
        default:
          throw new HttpRefusal(405, "Method not allowed", {
            allow: "POST, GET, DELETE",
          });
      }
    } catch (error) {
      if (!(error instanceof HttpRefusal)) {
        this.#gateway.logger.error("an HTTP request failed", { error });
      }
      if (response.headersSent) {
        response.destroy();
        return;
      }
      const [status, message, headers] =
        error instanceof HttpRefusal
          ? [error.status, error.message, error.headers]
          : [500, "Internal error", {}];
      answer(
        response,
        status,
        {
          kind: "error",
          id: null,
          error: { code: ERROR.invalidRequest, message },
        },
        headers,
      );
    }
  }

  // A page in a browser can reach a server on this machine by a name that it
  // points at 127.0.0.1. Such a request has the name of the page in Host, and
  // the page in Origin.
  #checkOrigin(request: IncomingMessage): void {
    const { host, origin } = request.headers;
    if (host === undefined || !this.#hosts.has(host.toLowerCase())) {
      throw new HttpRefusal(403, "This host name is not allowed");
    }
    const { origins } = this.#gateway.config.http;
    if (origin !== undefined && !origins.includes(origin)) {
      throw new HttpRefusal(403, "This origin is not allowed");
    }
  }

  // Compares with every token, whichever fits, and compares digests, which
  // have one length. So the time says nothing about any of them.
  #authenticate(request: IncomingMessage): string {
    if (this.#tokens.length === 0) return this.#gateway.config.principal;
    const match = /^Bearer ([\x21-\x7e]{1,4096})$/i.exec(
      request.headers.authorization ?? "",
    );
    const given = hashOf(match?.[1] ?? "");
    let found: string | undefined;
    for (const { name, hash } of this.#tokens) {
      if (timingSafeEqual(hash, given)) found = name;
    }
    if (match && found !== undefined) return found;
    throw new HttpRefusal(401, "A bearer token is needed", {
      "www-authenticate": 'Bearer realm="gauntlet guard"',
    });
  }

  async #post(
    request: IncomingMessage,
    response: ServerResponse,
    principal: string,
  ): Promise<void> {
    const type = (request.headers["content-type"] ?? "").split(";")[0];
    if (type?.trim().toLowerCase() !== "application/json") {
      throw new HttpRefusal(415, "The content type is application/json");
    }
    const accept = request.headers.accept ?? "";
    if (
      !/\*\/\*/.test(accept) &&
      !(/application\/json/i.test(accept) && /text\/event-stream/i.test(accept))
    ) {
      throw new HttpRefusal(
        406,
        "Accept has to list application/json and text/event-stream",
      );
    }
    const parsed = await readBody(request);
    const version = request.headers["mcp-protocol-version"];
    const message = parsed.ok ? parsed.message : undefined;
    const params =
      message?.kind === "request" || message?.kind === "notification"
        ? message.params
        : {};
    const modern =
      Object.hasOwn(objectAt(params, "_meta"), META.version) ||
      (message?.kind === "request" && message.method === "server/discover") ||
      (typeof version === "string" && version >= MODERN);
    if (!parsed.ok) {
      const { id, error } = parsed;
      answer(response, 400, { kind: "error", id, error });
      return;
    }
    if (modern) {
      await this.#modern(request, response, parsed, principal);
      return;
    }
    if (message?.kind === "request" && message.method === "initialize") {
      const session = this.#begin(principal);
      response.setHeader("mcp-session-id", session.id);
      await this.#exchange(session, parsed, response);
      return;
    }
    // Absent means a revision from before the header.
    if (version !== undefined && !KNOWN.includes(String(version))) {
      throw new HttpRefusal(400, "Unsupported protocol version");
    }
    const session = this.#session(request, principal);
    await this.#exchange(session, parsed, response);
  }

  // Each request is on its own. What the policy keeps for a session is kept
  // for the principal, since nothing else ties two requests together.
  async #modern(
    request: IncomingMessage,
    response: ServerResponse,
    parsed: ParsedMessage,
    principal: string,
  ): Promise<void> {
    const problem = parsed.ok
      ? (headerProblem(request, parsed.message) ??
        (await this.#paramProblem(request, parsed.message)))
      : undefined;
    if (problem !== undefined) {
      const id =
        parsed.ok && parsed.message.kind === "request"
          ? parsed.message.id
          : null;
      const error = { code: ERROR.headerMismatch, message: problem };
      answer(response, 400, { kind: "error", id, error });
      return;
    }
    const session = this.#gateway.sessions.open(
      `principal-${principal}`,
      principal,
      "unknown",
    );
    const front = new Front({
      gateway: this.#gateway,
      session,
      notify: () => {},
    });
    // Closing the response is how a client cancels in this revision.
    response.on("close", () => front.close());
    await this.#reply(front, parsed, response, true);
  }

  // Arguments that the schema of the tool wants repeated in headers.
  async #paramProblem(
    request: IncomingMessage,
    message: Message,
  ): Promise<string | undefined> {
    if (message.kind !== "request" || message.method !== "tools/call") {
      return undefined;
    }
    const { name, arguments: args } = message.params;
    if (typeof name !== "string" || !isRecord(args)) return undefined;
    // A server that is down is for the call itself to report.
    const tool = await this.#gateway.catalog.find(name).catch(() => undefined);
    if (!tool || tool.blocked) return undefined;
    const wanted = paramHeaders(
      mirroredParams(tool.definition.inputSchema),
      args as JsonObject,
    );
    const wrong = Object.entries(wanted).find(([header, value]) => {
      const given = request.headers[header];
      return (
        typeof given !== "string" ||
        readHeaderValue(given) !== readHeaderValue(value)
      );
    });
    return wrong && `${wrong[0]} is not the argument in the body`;
  }

  async #exchange(
    session: LegacySession,
    parsed: ParsedMessage,
    response: ServerResponse,
  ): Promise<void> {
    session.lastUsed = this.#gateway.clock.monotonic();
    session.open += 1;
    try {
      await this.#reply(session.front, parsed, response, false);
    } finally {
      session.open -= 1;
      session.lastUsed = this.#gateway.clock.monotonic();
    }
  }

  // One JSON object, unless there is something to say before the answer. Then
  // a stream, which ends with the answer.
  async #reply(
    front: Front,
    parsed: ParsedMessage,
    response: ServerResponse,
    modern: boolean,
  ): Promise<void> {
    const isRequest = !parsed.ok || parsed.message.kind === "request";
    if (!isRequest) {
      await front.handle(
        parsed,
        () => {},
        async () => {},
      );
      response.writeHead(202).end();
      return;
    }
    let answered = false;
    const out = (message: Message): void => {
      if (response.destroyed) return;
      if (!response.headersSent) this.#openStream(response);
      this.#event(response, message);
    };
    await front.handle(parsed, out, async (message) => {
      answered = true;
      if (response.destroyed) return;
      if (response.headersSent) {
        response.end(eventOf(message));
      } else {
        answer(response, modern ? statusOf(message) : 200, message);
      }
      if (!response.writableFinished) await finished(response);
    });
    // Cancelled. There is no answer to that, and the response has to end.
    if (!answered && !response.headersSent) response.writeHead(202);
    if (!answered) response.end();
  }

  #stream(
    request: IncomingMessage,
    response: ServerResponse,
    principal: string,
  ): void {
    if (!/text\/event-stream/i.test(request.headers.accept ?? "")) {
      throw new HttpRefusal(405, "Method not allowed", { allow: "POST" });
    }
    const session = this.#session(request, principal);
    if (session.stream && !session.stream.destroyed) {
      throw new HttpRefusal(409, "This session has a stream already");
    }
    session.stream = response;
    session.lastUsed = this.#gateway.clock.monotonic();
    this.#openStream(response);
    response.on("close", () => {
      if (session.stream === response) session.stream = undefined;
      session.lastUsed = this.#gateway.clock.monotonic();
    });
  }

  #openStream(response: ServerResponse): void {
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      // nginx would otherwise hold events back until it has a buffer full.
      "x-accel-buffering": "no",
    });
    response.write(": open\n\n");
    const { clock } = this.#gateway;
    const ended = new AbortController();
    response.on("close", () => ended.abort());
    void (async () => {
      while (!ended.signal.aborted) {
        await clock.sleep(KEEP_ALIVE_MS, ended.signal);
        response.write(": still here\n\n");
      }
    })().catch(() => {});
  }

  #event(response: ServerResponse, message: Message): void {
    if (message.kind !== "request" && response.writableLength > MAX_UNREAD) {
      this.#gateway.telemetry.dropped.add(1);
      return;
    }
    response.write(eventOf(message));
  }

  #begin(principal: string): LegacySession {
    if (this.#sessions.size >= MAX_SESSIONS) {
      throw new HttpRefusal(503, "Too many sessions", { "retry-after": "60" });
    }
    const id = this.#gateway.ids("ses");
    const session: LegacySession = {
      id,
      principal,
      front: new Front({
        gateway: this.#gateway,
        session: this.#gateway.sessions.open(id, principal, "unknown"),
        notify: (message) => {
          const { stream } = session;
          if (stream && !stream.destroyed) this.#event(stream, message);
          else this.#gateway.telemetry.dropped.add(1);
        },
      }),
      stream: undefined,
      lastUsed: this.#gateway.clock.monotonic(),
      open: 0,
    };
    this.#sessions.set(id, session);
    return session;
  }

  // An id is not a proof of who is asking. Someone else's session is answered
  // like one that does not exist.
  #session(request: IncomingMessage, principal: string): LegacySession {
    const id = request.headers["mcp-session-id"];
    if (typeof id !== "string") {
      throw new HttpRefusal(400, "The header Mcp-Session-Id is missing");
    }
    const session = this.#sessions.get(id);
    if (!session || session.principal !== principal) {
      throw new HttpRefusal(404, "There is no such session");
    }
    return session;
  }

  #end(session: LegacySession): void {
    this.#sessions.delete(session.id);
    session.front.close();
    session.stream?.end();
    this.#gateway.sessions.close(session.id);
  }

  async #sweep(): Promise<void> {
    const { clock } = this.#gateway;
    const { signal } = this.#stopped;
    while (!signal.aborted) {
      await clock.sleep(SWEEP_MS, signal).catch(() => {});
      const edge = clock.monotonic() - IDLE_MS;
      for (const session of [...this.#sessions.values()]) {
        const busy = session.open > 0 || session.stream !== undefined;
        if (!busy && session.lastUsed < edge) this.#end(session);
      }
    }
  }
}

const KNOWN: readonly string[] = [...LEGACY, "2025-03-26"];

// The headers repeat what is in the body, for a proxy that routes by them. If
// the two say different things, somebody was checked for one and gets the
// other.
function headerProblem(
  request: IncomingMessage,
  message: Message,
): string | undefined {
  if (message.kind !== "request") return undefined;
  const { method, params } = message;
  const { headers } = request;
  const version = objectAt(params, "_meta")[META.version];
  if (headers["mcp-protocol-version"] !== version) {
    return "MCP-Protocol-Version is not the version in the body";
  }
  if (headers["mcp-method"] !== method) {
    return "Mcp-Method is not the method in the body";
  }
  const target =
    method === "resources/read"
      ? params.uri
      : ["tools/call", "prompts/get"].includes(method)
        ? params.name
        : undefined;
  if (typeof target !== "string") return undefined;
  const name = headers["mcp-name"];
  if (typeof name !== "string" || readHeaderValue(name) !== target) {
    return `Mcp-Name is not ${headerValue(target)}`;
  }
  return undefined;
}

function statusOf(message: Message): number {
  if (message.kind !== "error") return 200;
  switch (message.error.code) {
    case ERROR.methodNotFound:
      return 404;
    case ERROR.invalidParams:
    case ERROR.invalidRequest:
    case ERROR.parse:
    case ERROR.unsupportedVersion:
    case ERROR.headerMismatch:
      return 400;
    default:
      return 200;
  }
}

async function readBody(request: IncomingMessage): Promise<ParsedMessage> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) {
      throw new HttpRefusal(413, `A message has at most ${MAX_BODY} bytes`, {
        connection: "close",
      });
    }
    chunks.push(chunk);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      Buffer.concat(chunks),
    );
  } catch {
    const error = { code: ERROR.parse, message: "Parse error: not UTF-8" };
    return { ok: false, id: null, error };
  }
  return parseMessage(text);
}

function answer(
  response: ServerResponse,
  status: number,
  message: Message,
  headers: Readonly<Record<string, string>> = {},
): void {
  response.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  response.end(encodeMessage(message));
}

function eventOf(message: Message): string {
  return `event: message\ndata: ${encodeMessage(message)}\n\n`;
}

function finished(response: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    if (response.writableFinished || response.destroyed) resolve();
    response.once("finish", () => resolve());
    response.once("close", () => resolve());
  });
}

function hashOf(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}
