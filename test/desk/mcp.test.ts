import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import type { Json, JsonObject } from "../../src/base/json.ts";
import { serveDesk } from "../../src/desk/mcp.ts";
import { DESK_TOOLS } from "../../src/desk/tools.ts";
import { type AgentWorld, agentWorld } from "./agent-world.ts";

type Message = JsonObject & { readonly id: Json };

async function connect(options: { readonly greet?: boolean } = {}) {
  const world = await agentWorld();
  const input = new PassThrough();
  const output = new PassThrough();
  const errors: string[] = [];
  const stop = new AbortController();
  const ended = serveDesk({
    desk: world.desk,
    caller: { principal: "scout", session: "s" },
    input,
    output,
    signal: stop.signal,
    onError: (message) => errors.push(message),
  });
  const heard: Message[] = [];
  let rest = "";
  output.on("data", (chunk: Buffer) => {
    const lines = (rest + chunk.toString()).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) heard.push(JSON.parse(line));
  });
  let ids = 0;
  const settle = async (): Promise<void> => {
    for (let turn = 0; turn < 50; turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      await world.world.clock.advance(0);
    }
  };
  const raw = async (text: string | Buffer): Promise<Message | undefined> => {
    const before = heard.length;
    input.write(text);
    await settle();
    return heard[before];
  };
  const ask = async (method: string, params?: Json): Promise<Message> => {
    ids += 1;
    const message = { jsonrpc: "2.0", id: ids, method };
    const text = JSON.stringify(
      params === undefined ? message : { ...message, params },
    );
    const answer = await raw(`${text}\n`);
    if (answer?.id !== ids) throw new Error(`no answer to ${text}`);
    return answer;
  };
  const tool = async (name: string, args: Json): Promise<JsonObject> => {
    const { result } = await ask("tools/call", { name, arguments: args });
    return result as JsonObject;
  };
  if (options.greet !== false) {
    await ask("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    await raw(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
    );
  }
  return { world, input, ended, heard, errors, stop, raw, ask, tool };
}

function errorOf(message: Message | undefined): number | undefined {
  return (message?.error as { code: number } | undefined)?.code;
}

async function orders(world: AgentWorld): Promise<number> {
  return (await world.events("order")).length;
}

describe("the server", () => {
  it("greets, lists the tools, and places an order", async () => {
    const it = await connect({ greet: false });
    const hello = await it.ask("initialize", { protocolVersion: "1999-01-01" });
    // One it does not know is answered with the newest it does.
    expect(hello.result).toMatchObject({
      protocolVersion: "2025-11-25",
      capabilities: { tools: {} },
    });
    const list = await it.ask("tools/list");
    const { tools } = list.result as { tools: JsonObject[] };
    expect(tools.map((tool) => tool.name)).toEqual(
      DESK_TOOLS.map((tool) => tool.name),
    );
    expect(tools[4]?.inputSchema).toEqual(DESK_TOOLS[4]?.inputSchema);
    const placed = await it.tool("propose_order", it.world.order());
    expect(placed).toMatchObject({
      isError: false,
      structuredContent: { status: "filled", filled: "10" },
    });
    expect(
      JSON.parse((placed.content as { text: string }[])[0]?.text ?? ""),
    ).toEqual(placed.structuredContent);
    const refused = await it.tool(
      "propose_order",
      it.world.order({ price: "200" }),
    );
    expect(refused.isError).toBe(true);
    it.input.end();
    await it.ended;
  });

  it("does nothing before it was greeted", async () => {
    const it = await connect({ greet: false });
    const early = await it.ask("tools/call", {
      name: "propose_order",
      arguments: it.world.order(),
    });
    expect(errorOf(early)).toBe(-32600);
    expect(errorOf(await it.ask("tools/list"))).toBe(-32600);
    expect((await it.ask("ping")).result).toEqual({});
    expect(await orders(it.world)).toBe(0);
  });

  const call = (args: string): string =>
    `{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"propose_order","arguments":${args}}}\n`;
  const good =
    '"symbol":"AAA","side":"buy","price":"100.1","time_in_force":"ioc","reduce_only":false,"client_id":"a"';

  it.each([
    ["is not JSON", "{\n", -32700],
    ["has a key twice", call(`{${good},"size":"1","size":"99"}`), -32700],
    ["is a batch", "[]\n", -32600],
    ["has no version", '{"id":1,"method":"ping"}\n', -32600],
    [
      "has an id that is no id",
      '{"jsonrpc":"2.0","id":{},"method":"ping"}\n',
      -32600,
    ],
    [
      "is for a method that is not there",
      '{"jsonrpc":"2.0","id":9,"method":"resources/list"}\n',
      -32601,
    ],
    [
      "is for a tool that is not there",
      '{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"release"}}\n',
      -32602,
    ],
    ["is not UTF-8", Buffer.from([0x22, 0xff, 0x22, 0x0a]), -32700],
    ["is too long", `"${"x".repeat(300_000)}"\n`, -32700],
  ])(
    "answers a message that %s with an error, and goes on",
    async (_, text, code) => {
      const it = await connect();
      expect(errorOf(await it.raw(text))).toBe(code);
      expect(await orders(it.world)).toBe(0);
      expect((await it.ask("ping")).result).toEqual({});
    },
  );

  it("does not answer a notification", async () => {
    const it = await connect();
    const text = JSON.stringify({
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name: "propose_order", arguments: it.world.order() },
    });
    expect(await it.raw(`${text}\n`)).toBeUndefined();
    // And does not trade on one, since nobody would hear how it ended.
    expect(await orders(it.world)).toBe(0);
  });

  it("puts a message together from its pieces", async () => {
    const it = await connect();
    const text = call(`{${good},"size":"1"}`);
    expect(await it.raw(text.slice(0, 40))).toBeUndefined();
    const answer = await it.raw(text.slice(40));
    expect(answer?.result).toMatchObject({ isError: false });
  });

  it("does not tell the client what broke", async () => {
    const it = await connect();
    Object.defineProperty(it.world.venue, "markPrice", {
      value: () => {
        throw new Error("/Users/ann/secret/path");
      },
    });
    const answer = await it.ask("tools/call", {
      name: "read_market",
      arguments: {},
    });
    expect(errorOf(answer)).toBe(-32603);
    expect(JSON.stringify(answer)).not.toMatch(/secret/);
    expect(it.errors.join()).toMatch(/secret/);
  });

  it("ends when it is told to", async () => {
    const it = await connect();
    it.stop.abort();
    await it.ended;
  });

  it("turns down more than it can work on at once", async () => {
    const it = await connect();
    const lines = Array.from({ length: 40 }, (_, at) =>
      JSON.stringify({
        jsonrpc: "2.0",
        id: `m${at}`,
        method: "tools/call",
        params: { name: "check_order", arguments: it.world.order() },
      }),
    );
    await it.raw(`${lines.join("\n")}\n`);
    const answers = it.heard.filter((item) => String(item.id).startsWith("m"));
    expect(answers.length).toBe(40);
    const busy = answers.filter((item) => errorOf(item) === -32000);
    // The first ones wait for each other, and the rest is not kept.
    expect(busy.length).toBeGreaterThan(0);
    const worked = answers.filter((item) => item.result !== undefined);
    expect(worked.length).toBe(40 - busy.length);
  });
});
