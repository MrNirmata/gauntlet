import type { Readable, Writable } from "node:stream";
import { messageOf } from "../base/errors.ts";
import { isPlainObject, type Json, parseJson } from "../base/json.ts";
import type { AgentDesk, Caller } from "./agent.ts";
import { callDeskTool, DESK_TOOLS } from "./tools.ts";

// Newest first. A client that asks for another one is offered the first.
const VERSIONS = ["2025-11-25", "2025-06-18"] as const;
const SERVER = { name: "gauntlet-desk", version: "1" };
const MAX_LINE = 256 * 1024;
// Requests that are not answered yet. One more is told so, and is not kept.
const MAX_IN_FLIGHT = 16;

const ERROR = {
  parse: -32700,
  invalid: -32600,
  method: -32601,
  params: -32602,
  internal: -32603,
  busy: -32000,
} as const;

type Id = string | number;
type Reply =
  | { readonly result: Json }
  | { readonly error: { readonly code: number; readonly message: string } };

export type DeskServerOptions = {
  readonly desk: AgentDesk;
  readonly caller: Caller;
  readonly input: Readable;
  readonly output: Writable;
  readonly signal?: AbortSignal;
  // Told about what went wrong in here. The client hears only that it did.
  readonly onError?: (message: string) => void;
};

// One client over a pair of pipes, one message a line, until its end is
// closed or the signal aborts. The tools are those of deskTools. The gateway
// of the guard module can stand in front of it like in front of any other
// server.
export async function serveDesk(options: DeskServerOptions): Promise<void> {
  const { input, output, signal } = options;
  const server = new DeskServer(options);
  const inFlight = new Set<Promise<void>>();
  const send = (id: Id | null, reply: Reply): Promise<void> =>
    new Promise((resolve) => {
      const line = JSON.stringify({ jsonrpc: "2.0", id, ...reply });
      // A client that is gone does not hear the answer. That is all.
      output.write(`${line}\n`, () => resolve());
    });
  const stop = (): void => {
    input.destroy();
  };
  const ignore = (): void => {};
  output.on("error", ignore);
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted) stop();
  try {
    for await (const line of linesOf(input)) {
      const message = readMessage(line);
      if (message === undefined) continue;
      if ("error" in message) {
        await send(message.id, { error: message.error });
        continue;
      }
      const { id, method, params } = message;
      if (id === undefined) {
        server.note(method);
        continue;
      }
      if (inFlight.size >= MAX_IN_FLIGHT) {
        const error = {
          code: ERROR.busy,
          message: "Too many requests at once",
        };
        await send(id, { error });
        continue;
      }
      const work = server
        .answer(method, params)
        .then((reply) => send(id, reply))
        .finally(() => inFlight.delete(work));
      inFlight.add(work);
    }
  } catch (error) {
    if (!signal?.aborted) throw error;
  } finally {
    signal?.removeEventListener("abort", stop);
    // What was asked for is carried through, and written down.
    await Promise.all(inFlight);
    output.off("error", ignore);
  }
}

class DeskServer {
  readonly #options: DeskServerOptions;
  #phase: "new" | "greeted" | "ready" = "new";

  constructor(options: DeskServerOptions) {
    this.#options = options;
  }

  note(method: string): void {
    if (method === "notifications/initialized" && this.#phase === "greeted") {
      this.#phase = "ready";
    }
  }

  async answer(method: string, params: Json | undefined): Promise<Reply> {
    if (params !== undefined && !isPlainObject(params)) {
      return failure(ERROR.params, "params is an object");
    }
    if (method === "ping") return { result: {} };
    if (method === "initialize") {
      if (this.#phase !== "new") {
        return failure(ERROR.invalid, "Already initialized");
      }
      this.#phase = "greeted";
      const asked = params?.protocolVersion;
      const version = VERSIONS.find((item) => item === asked) ?? VERSIONS[0];
      return {
        result: {
          protocolVersion: version,
          capabilities: { tools: {} },
          serverInfo: SERVER,
          instructions:
            "A paper trading desk. Amounts are decimal strings. A refusal lists every check that failed.",
        },
      };
    }
    if (this.#phase === "new") {
      return failure(ERROR.invalid, "Not initialized");
    }
    switch (method) {
      case "tools/list":
        return {
          result: {
            tools: DESK_TOOLS.map(
              ({ name, description, effect, inputSchema }) => ({
                name,
                description,
                inputSchema,
                annotations: {
                  readOnlyHint: effect === "read",
                  // The same client id twice is one order, one cancel twice is
                  // one cancel.
                  idempotentHint: true,
                  openWorldHint: false,
                },
              }),
            ),
          },
        };
      case "tools/call":
        return this.#call(params);
      default:
        return failure(ERROR.method, "Method not found");
    }
  }

  async #call(params: Json | undefined): Promise<Reply> {
    if (!isPlainObject(params) || typeof params.name !== "string") {
      return failure(ERROR.params, "tools/call needs the name of a tool");
    }
    const { desk, caller, onError } = this.#options;
    const args = (params.arguments ?? {}) as Json;
    try {
      const answer = await callDeskTool(desk, caller, params.name, args);
      if (answer === undefined) {
        return failure(ERROR.params, "Unknown tool");
      }
      return {
        result: {
          content: [{ type: "text", text: JSON.stringify(answer.data) }],
          structuredContent: answer.data,
          isError: !answer.ok,
        },
      };
    } catch (error) {
      onError?.(messageOf(error));
      return failure(
        ERROR.internal,
        "The desk failed. An order may exist: ask again with the same client_id",
      );
    }
  }
}

function failure(code: number, message: string): Reply {
  return { error: { code, message } };
}

type Message = {
  // Absent on a notification.
  readonly id?: Id;
  readonly method: string;
  readonly params?: Json;
};
type Bad = {
  readonly id: Id | null;
  readonly error: { readonly code: number; readonly message: string };
};

function readMessage(line: string | undefined): Message | Bad | undefined {
  const bad = (code: number, message: string, id: Id | null = null): Bad => ({
    id,
    error: { code, message },
  });
  if (line === undefined) {
    return bad(ERROR.parse, `A message is UTF-8 of at most ${MAX_LINE} bytes`);
  }
  if (line.trim() === "") return undefined;
  let value: Json;
  try {
    // Refuses a key that is there twice, so nobody in front of this server
    // can have read another order than the one that is placed.
    value = parseJson(line);
  } catch (error) {
    return bad(ERROR.parse, messageOf(error));
  }
  if (!isPlainObject(value) || value.jsonrpc !== "2.0") {
    return bad(ERROR.invalid, "One JSON-RPC 2.0 message a line");
  }
  const { id, method, params } = value;
  const isId = typeof id === "string" || Number.isSafeInteger(id);
  if (typeof method !== "string") {
    // An answer to something that was never asked.
    if (isId && ("result" in value || "error" in value)) return undefined;
    return bad(ERROR.invalid, "A message has a method");
  }
  if (id !== undefined && !isId) {
    return bad(ERROR.invalid, "An id is a string or a whole number");
  }
  return {
    ...(id === undefined ? {} : { id: id as Id }),
    method,
    ...(params === undefined ? {} : { params: params as Json }),
  };
}

// Undefined for a line that is too long or not UTF-8. It is skipped to its
// end without being kept.
async function* linesOf(input: Readable): AsyncGenerator<string | undefined> {
  let parts: Buffer[] = [];
  let size = 0;
  const flush = (): string | undefined => {
    const whole = size > MAX_LINE ? undefined : Buffer.concat(parts);
    parts = [];
    size = 0;
    if (whole === undefined) return undefined;
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(whole);
    } catch {
      return undefined;
    }
  };
  for await (const chunk of input) {
    let rest = Buffer.from(chunk as Uint8Array | string);
    for (;;) {
      const end = rest.indexOf(0x0a);
      const piece = end === -1 ? rest : rest.subarray(0, end);
      size += piece.length;
      if (size <= MAX_LINE) parts.push(piece);
      else parts = [];
      if (end === -1) break;
      yield flush();
      rest = rest.subarray(end + 1);
    }
  }
  if (size > 0) yield flush();
}
