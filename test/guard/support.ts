import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { onTestFinished } from "vitest";
import { type Clock, systemClock } from "../../src/base/clock.ts";
import { isRecord, type Json, type JsonObject } from "../../src/base/json.ts";
import { createLogger } from "../../src/base/log.ts";
import { Prng } from "../../src/base/prng.ts";
import { type GuardSetup, readConfig } from "../../src/guard/config.ts";
import { Front } from "../../src/guard/front.ts";
import { Gateway } from "../../src/guard/gateway.ts";
import type { HttpFetch } from "../../src/guard/http-client.ts";
import {
  encodeMessage,
  type Message,
  parseMessage,
} from "../../src/guard/protocol.ts";
import type { JournalRecord } from "../../src/journal/index.ts";

export function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "guard-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export type Reply = { readonly result: JsonObject } | { readonly error: Json };

type Stream = {
  send(message: JsonObject): void;
  ask(method: string, params: JsonObject): Promise<JsonObject>;
};

export type Handler = (
  params: JsonObject,
  stream: Stream,
) => Reply | Promise<Reply>;

// An MCP server that lives in a fetch function. What it was sent is kept as
// the bytes that arrived.
export class FakeServer {
  readonly bodies: string[] = [];
  readonly #handlers: Record<string, Handler>;
  readonly #asked = new Map<unknown, (answer: JsonObject) => void>();
  tools: JsonObject[];
  #next = 1;

  constructor(tools: JsonObject[], handlers: Record<string, Handler>) {
    this.tools = tools;
    this.#handlers = {
      initialize: () => ({
        result: {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {}, resources: {}, prompts: {} },
          serverInfo: { name: "fake", version: "1" },
        },
      }),
      "server/discover": () => ({
        result: {
          resultType: "complete",
          supportedVersions: ["2026-07-28"],
          capabilities: { tools: {}, resources: {}, prompts: {} },
          ttlMs: 0,
          cacheScope: "private",
        },
      }),
      "tools/list": () => ({ result: { tools: this.tools } }),
      ping: () => ({ result: {} }),
      ...handlers,
    };
  }

  // The parameters of the calls that arrived.
  get calls(): JsonObject[] {
    return this.bodies
      .map((body) => JSON.parse(body) as JsonObject)
      .filter((message) => message.method === "tools/call")
      .map((message) => message.params as JsonObject);
  }

  readonly fetch: HttpFetch = async (_url, { method, body }) => {
    if (method !== "POST") return new Response(null, { status: 200 });
    const text = String(body);
    this.bodies.push(text);
    const message = JSON.parse(text) as JsonObject;
    if (typeof message.method !== "string" || message.id === undefined) {
      this.#asked.get(message.id)?.(message);
      return new Response(null, { status: 202 });
    }
    const { id } = message;
    const handler = this.#handlers[message.method];
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start: async (controller) => {
        const send = (value: JsonObject): void =>
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ jsonrpc: "2.0", ...value })}\n\n`,
            ),
          );
        const reply = handler
          ? await handler((message.params ?? {}) as JsonObject, {
              send,
              ask: (asked, params) => {
                const own = `server-${this.#next}`;
                this.#next += 1;
                send({ id: own, method: asked, params });
                return new Promise((resolve) => this.#asked.set(own, resolve));
              },
            })
          : { error: { code: -32601, message: "Method not found" } };
        // The gateway may have hung up.
        try {
          send({ id, ...reply });
          controller.close();
        } catch {}
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };
}

export const reads = { readOnlyHint: true };
export const writes = { readOnlyHint: false, destructiveHint: false };

export function tool(
  name: string,
  properties: JsonObject,
  annotations: JsonObject = reads,
  more: JsonObject = {},
): JsonObject {
  return {
    name,
    description: `The tool ${name}.`,
    inputSchema: {
      type: "object",
      properties,
      required: Object.keys(properties),
    },
    annotations,
    ...more,
  };
}

export function text(value: string): Reply {
  return { result: { content: [{ type: "text", text: value }] } };
}

export type Harness = {
  readonly dir?: string;
  readonly servers: Readonly<Record<string, { readonly fetch: HttpFetch }>>;
  readonly config?: JsonObject;
  readonly serverConfig?: JsonObject;
  readonly policy?: string;
  readonly clock?: Clock;
};

// A gateway in this process, in front of servers in this process.
export async function openGateway(options: Harness): Promise<{
  gateway: Gateway;
  setup: GuardSetup;
  logs: string[];
}> {
  const { servers, clock = systemClock } = options;
  const dir = options.dir ?? tempDir();
  const setup: GuardSetup = {
    config: readConfig({
      servers: Object.fromEntries(
        Object.keys(servers).map((name) => [
          name,
          {
            url: `http://${name}.test/mcp`,
            protocol: "legacy",
            ...options.serverConfig,
          },
        ]),
      ),
      approvals: { wait: "0s" },
      journal: { sync: "never" },
      ...options.config,
    }),
    policyFile: options.policy,
    lockFile: path.join(dir, "gauntlet.lock.json"),
    stateDir: path.join(dir, "state"),
    cwd: dir,
  };
  const logs: string[] = [];
  const gateway = await Gateway.open({
    setup,
    env: {},
    clock,
    logger: createLogger({
      level: "debug",
      clock,
      write: (line) => void logs.push(line),
    }),
    prng: new Prng(1),
    fetch: (url, init) => {
      const [name = ""] = new URL(url).hostname.split(".");
      // A test that gives the address of a real server has only that one.
      const server = servers[name] ?? Object.values(servers)[0];
      if (!server) throw new Error(`no server at ${url}`);
      return server.fetch(url, init);
    },
  });
  onTestFinished(() => gateway.close());
  return { gateway, setup, logs };
}

type Answer = JsonObject & { readonly result?: Json; readonly error?: Json };

// A client that speaks to the front in bytes, and keeps the bytes it got.
export class Client {
  readonly received: string[] = [];
  readonly #front: Front;
  readonly #answer: (request: JsonObject) => JsonObject;
  #next = 1;

  constructor(
    gateway: Gateway,
    session = "ses_test",
    answer: (request: JsonObject) => JsonObject = () => ({}),
  ) {
    this.#answer = answer;
    this.#front = new Front({
      gateway,
      session: gateway.sessions.open(session, "local", "test"),
      notify: (message) => this.#take(message),
    });
  }

  #take(message: Message): void {
    this.received.push(encodeMessage(message));
    if (message.kind !== "request") return;
    const result = this.#answer(message.params);
    void this.raw(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  }

  // The answer to a line, as a client reads it.
  async raw(line: string): Promise<Answer | undefined> {
    let answer: Answer | undefined;
    await this.#front.handle(
      parseMessage(line),
      (message) => this.#take(message),
      async (message) => {
        const bytes = encodeMessage(message);
        this.received.push(bytes);
        answer = JSON.parse(bytes) as Answer;
      },
    );
    return answer;
  }

  async request(method: string, params: JsonObject = {}): Promise<Answer> {
    const id = this.#next;
    this.#next += 1;
    const line = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    const answer = await this.raw(line);
    if (!answer) throw new Error(`no answer to ${method}`);
    return answer;
  }

  start(capabilities: JsonObject = {}): Promise<Answer> {
    return this.request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities,
      clientInfo: { name: "test", version: "1" },
    });
  }

  async call(name: string, args: JsonObject = {}): Promise<JsonObject> {
    const answer = await this.request("tools/call", { name, arguments: args });
    if (!isRecord(answer.result)) {
      throw new Error(`no result: ${JSON.stringify(answer)}`);
    }
    return answer.result as JsonObject;
  }

  close(): void {
    this.#front.close();
  }
}

export function textOf(result: JsonObject): string {
  const content = (result.content ?? []) as readonly JsonObject[];
  return content.map((block) => String(block.text ?? "")).join("\n");
}

export async function recordsOf(gateway: Gateway): Promise<JournalRecord[]> {
  await gateway.ledger.settled();
  const records: JournalRecord[] = [];
  for await (const record of gateway.ledger.read(1)) records.push(record);
  return records;
}

export function dataOf(records: JournalRecord[], type: string): JsonObject[] {
  return records
    .filter((record) => record.type === type)
    .map((record) => record.data as JsonObject);
}

export function policyFile(dir: string, rules: string): string {
  const file = path.join(dir, "guard.policy");
  writeFileSync(file, `policy "test"\n${rules}\ndefault deny\n`);
  return file;
}
