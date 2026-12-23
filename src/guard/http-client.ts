import { withDeadline } from "../base/async.ts";
import type { Clock } from "../base/clock.ts";
import { GauntletError, isGauntletError } from "../base/errors.ts";
import { isRecord, type Json, type JsonObject } from "../base/json.ts";
import { SseParser } from "../models/sse.ts";
import type { Channel, SendOptions } from "./peer.ts";
import {
  encodeMessage,
  type Message,
  MODERN,
  type ParsedMessage,
  parseMessage,
} from "./protocol.ts";

// The part of fetch that is used. The global one fits.
export type HttpFetch = (url: string, init: RequestInit) => Promise<Response>;

export type HttpChannelOptions = {
  readonly name: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly fetch: HttpFetch;
  readonly clock: Clock;
  readonly maxMessageBytes: number;
  onMessage(parsed: ParsedMessage): void;
  // The headers a tool wants its arguments repeated in.
  paramHeaders(tool: string, args: JsonObject): Record<string, string>;
};

export const SESSION_ENDED = "session-ended";
const SESSION_HEADER = "mcp-session-id";
const CLOSE_TIMEOUT_MS = 1000;

// The client side of Streamable HTTP. Each message is a POST of its own.
export class HttpChannel implements Channel {
  readonly answersInSend = true;
  readonly #options: HttpChannelOptions;
  #version: string | undefined;
  #session: string | undefined;

  constructor(options: HttpChannelOptions) {
    this.#options = options;
  }

  // What the handshake settled on. Later requests carry it in a header.
  use(version: string): void {
    this.#version = version;
  }

  async send(message: Message, { signal }: SendOptions): Promise<void> {
    const { name, url, fetch } = this.#options;
    // In the revision without sessions, closing the response cancels.
    if (
      this.#version === MODERN &&
      message.kind === "notification" &&
      message.method === "notifications/cancelled"
    ) {
      return;
    }
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: this.#headers(message),
        body: encodeMessage(message),
        signal,
        // A redirect would take the credentials to a host nobody configured.
        redirect: "manual",
      });
    } catch (error) {
      throw this.#failure(error, signal);
    }
    try {
      await this.#read(message, response, signal);
    } finally {
      response.body?.cancel().catch(() => {});
    }
    if (response.ok) return;
    if (response.status === 404 && this.#session !== undefined) {
      throw new GauntletError("unavailable", `${name} ended the session`, {
        details: { kind: SESSION_ENDED },
      });
    }
  }

  async close(): Promise<void> {
    const session = this.#session;
    if (session === undefined) return;
    this.#session = undefined;
    const { clock, fetch, url, headers } = this.#options;
    await withDeadline(clock, CLOSE_TIMEOUT_MS, undefined, async (signal) => {
      const response = await fetch(url, {
        method: "DELETE",
        headers: { ...headers, [SESSION_HEADER]: session },
        signal,
        redirect: "manual",
      });
      await response.body?.cancel();
    }).catch(() => {});
  }

  #headers(message: Message): Record<string, string> {
    const headers: Record<string, string> = {
      ...this.#options.headers,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (this.#session !== undefined) headers[SESSION_HEADER] = this.#session;
    if (this.#version !== undefined) {
      headers["mcp-protocol-version"] = this.#version;
    }
    if (this.#version !== MODERN || message.kind !== "request") return headers;
    headers["mcp-method"] = message.method;
    const { name, uri, arguments: args } = message.params;
    const target =
      message.method === "resources/read"
        ? uri
        : ["tools/call", "prompts/get"].includes(message.method)
          ? name
          : undefined;
    if (typeof target === "string") headers["mcp-name"] = headerValue(target);
    if (message.method === "tools/call" && typeof name === "string") {
      const given = isRecord(args) ? (args as JsonObject) : {};
      Object.assign(headers, this.#options.paramHeaders(name, given));
    }
    return headers;
  }

  async #read(
    message: Message,
    response: Response,
    signal: AbortSignal,
  ): Promise<void> {
    const { name, onMessage, maxMessageBytes } = this.#options;
    if (message.kind === "request" && message.method === "initialize") {
      const session = response.headers.get(SESSION_HEADER);
      if (session !== null && /^[\x21-\x7e]{1,1024}$/.test(session)) {
        this.#session = session;
      }
    }
    const type = (response.headers.get("content-type") ?? "").toLowerCase();
    if (response.ok && type.startsWith("text/event-stream")) {
      const parser = new SseParser(maxMessageBytes);
      for await (const chunk of this.#chunks(response, signal)) {
        for (const event of parser.push(chunk)) {
          if (event.type === "message" && event.data !== "") {
            onMessage(parseMessage(event.data));
          }
        }
      }
      return;
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of this.#chunks(response, signal)) {
      size += chunk.length;
      if (size > maxMessageBytes) {
        throw new GauntletError(
          "limit-exceeded",
          `${name} sent a message over ${maxMessageBytes} bytes`,
        );
      }
      chunks.push(chunk);
    }
    // An error with a status can be a JSON-RPC answer as well.
    const parsed =
      size > 0 && type.startsWith("application/json")
        ? parseMessage(new TextDecoder().decode(Buffer.concat(chunks)))
        : undefined;
    if (parsed?.ok) {
      onMessage(parsed);
      return;
    }
    if (!response.ok) {
      throw new GauntletError(
        "unavailable",
        `${name} answered with status ${response.status}`,
        { details: { status: response.status } },
      );
    }
    if (parsed) onMessage(parsed);
  }

  async *#chunks(
    response: Response,
    signal: AbortSignal,
  ): AsyncGenerator<Uint8Array> {
    if (!response.body) return;
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        yield value;
      }
    } catch (error) {
      throw this.#failure(error, signal);
    } finally {
      reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  // The message of fetch can hold a header value. It is not passed on.
  #failure(error: unknown, signal: AbortSignal): GauntletError {
    if (isGauntletError(error)) return error;
    if (signal.aborted) {
      return isGauntletError(signal.reason)
        ? signal.reason
        : new GauntletError("cancelled", "the request was cancelled");
    }
    const cause = error instanceof Error ? error.cause : undefined;
    const code =
      isRecord(cause) || cause instanceof Error
        ? Reflect.get(cause, "code")
        : undefined;
    const why = typeof code === "string" ? ` (${code})` : "";
    return new GauntletError(
      "unavailable",
      `cannot reach ${this.#options.name}${why}`,
    );
  }
}

const SENTINEL = /^=\?base64\?.*\?=$/s;

// Visible ASCII goes as it is, and the rest in the wrapping the specification
// gives. A line break in a value would start a header of its own.
export function headerValue(text: string): string {
  const plain =
    /^[\x20-\x7e\t]*$/.test(text) && text === text.trim() && text !== "";
  if (plain && !SENTINEL.test(text)) return text;
  return `=?base64?${Buffer.from(text).toString("base64")}?=`;
}

// The text a header stands for, or undefined when it is not well-formed.
export function readHeaderValue(value: string): string | undefined {
  if (!SENTINEL.test(value)) return value;
  const inner = value.slice("=?base64?".length, -"?=".length);
  const bytes = Buffer.from(inner, "base64");
  // Buffer passes over what is not base64.
  if (bytes.toString("base64") !== inner) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    return undefined;
  }
}

export type MirroredParam = {
  readonly path: readonly string[];
  readonly header: string;
};

// The arguments that a schema asks to have repeated in headers. Throws for a
// schema that breaks the rules for it, and the tool is then left out, as the
// specification wants.
export function mirroredParams(schema: JsonObject): readonly MirroredParam[] {
  const found: MirroredParam[] = [];
  const invalid = (why: string): GauntletError =>
    new GauntletError("invalid-argument", `x-mcp-header ${why}`);
  const visit = (node: Json, path: readonly string[] | undefined): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item, undefined);
      return;
    }
    if (!isRecord(node)) return;
    const schemaNode = node as JsonObject;
    const header = schemaNode["x-mcp-header"];
    if (header !== undefined) {
      if (
        typeof header !== "string" ||
        !/^[!#$%&'*+\-.^_`|~\w]+$/.test(header)
      ) {
        throw invalid("is not a header name");
      }
      if (path === undefined || path.length === 0) {
        throw invalid("is on something that is not a plain property");
      }
      if (!["string", "integer", "boolean"].includes(String(schemaNode.type))) {
        throw invalid(
          "is on something other than a string, integer, or boolean",
        );
      }
      if (found.some((item) => sameName(item.header, header))) {
        throw invalid("is there twice");
      }
      found.push({ path, header });
    }
    for (const [key, value] of Object.entries(schemaNode)) {
      if (key === "properties" && isRecord(value)) {
        for (const [name, inner] of Object.entries(value as JsonObject)) {
          visit(inner, path && [...path, name]);
        }
      } else if (!DATA_KEYWORDS.includes(key)) {
        visit(value, undefined);
      }
    }
  };
  visit(schema, []);
  return found;
}

// Keywords whose value is data and not a schema.
const DATA_KEYWORDS = ["const", "default", "enum", "examples"];

function sameName(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

export function paramHeaders(
  params: readonly MirroredParam[],
  args: JsonObject,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const { path, header } of params) {
    let value: Json | undefined = args;
    for (const key of path) {
      value =
        isRecord(value) && Object.hasOwn(value, key)
          ? (value as JsonObject)[key]
          : undefined;
    }
    if (["string", "number", "boolean"].includes(typeof value)) {
      headers[`mcp-param-${header.toLowerCase()}`] = headerValue(String(value));
    }
  }
  return headers;
}
