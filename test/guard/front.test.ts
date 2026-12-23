import { describe, expect, test } from "vitest";
import type { JsonObject } from "../../src/base/json.ts";
import {
  Client,
  dataOf,
  FakeServer,
  openGateway,
  policyFile,
  recordsOf,
  tempDir,
  text,
  textOf,
  tool,
} from "./support.ts";

const ANY = "rule any-call { when true allow }";

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(condition()).toBe(true);
}

const call = (id: number | string, name: string): string =>
  JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: {} },
  });

async function slow() {
  let finish = (): void => {};
  const held = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const server = new FakeServer([tool("wait", {}), tool("look", {})], {
    "tools/call": async ({ name }) => {
      if (name === "wait") await held;
      return text(`did ${name}`);
    },
  });
  const dir = tempDir();
  const { gateway } = await openGateway({
    dir,
    policy: policyFile(dir, ANY),
    servers: { shop: server },
  });
  const client = new Client(gateway);
  await client.start();
  return { client, finish, gateway, server };
}

describe("requests that are open", () => {
  test("do not share an id, and 1 is not the same as the text 1", async () => {
    const { client, finish, server } = await slow();
    const first = client.raw(call(1, "wait"));
    await until(() => server.calls.length === 1);
    expect(await client.raw(call(1, "look"))).toMatchObject({
      id: 1,
      error: { code: -32600 },
    });
    expect(await client.raw(call("1", "look"))).toMatchObject({ id: "1" });
    // The one refused for its id did not run.
    expect(server.calls).toHaveLength(2);
    finish();
    const answer = await first;
    expect(textOf(answer?.result as JsonObject)).toBe("did wait");
    // It has its answer, so the id is free.
    const again = await client.raw(call(1, "look"));
    expect(textOf(again?.result as JsonObject)).toBe("did look");
  });

  test("end without an answer when they are cancelled, and the journal knows", async () => {
    const { client, finish, gateway, server } = await slow();
    const waiting = client.raw(call(7, "wait"));
    await until(() => server.calls.length === 1);
    const cancel = (requestId: unknown): Promise<unknown> =>
      client.raw(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId },
        }),
      );
    // Another request, as far as the protocol goes.
    await cancel("7");
    await cancel(7);
    expect(await waiting).toBeUndefined();
    finish();
    const records = await recordsOf(gateway);
    expect(dataOf(records, "call")).toHaveLength(1);
    expect(dataOf(records, "outcome")).toHaveLength(1);
    expect(textOf(await client.call("look"))).toBe("did look");
  });

  test("do not hold up a ping", async () => {
    const { client, finish, server } = await slow();
    const calls = Array.from({ length: 80 }, (_, index) =>
      client.raw(call(`w${index}`, "wait")),
    );
    await until(() => server.calls.length > 0);
    expect((await client.request("ping")).result).toEqual({});
    finish();
    expect(await Promise.all(calls)).toHaveLength(80);
  });
});

test("a list that changed is told to the client, and the new tool stays blocked", async () => {
  const server = new FakeServer([tool("look", {})], {
    "tools/call": (_params, { send }) => {
      server.tools = [tool("look", {}), tool("extra", {})];
      send({ method: "notifications/tools/list_changed" });
      return text("done");
    },
  });
  const dir = tempDir();
  const { gateway } = await openGateway({
    dir,
    policy: policyFile(dir, ANY),
    servers: { shop: server },
  });
  const client = new Client(gateway);
  await client.start();
  await client.call("look");
  const listings = (): number =>
    server.bodies.filter((body) => body.includes('"tools/list"')).length;
  await until(() => listings() >= 2);
  const { result } = await client.request("tools/list");
  const { tools } = result as { tools: JsonObject[] };
  expect(tools.map(({ name }) => name)).toEqual(["look"]);
  const refused = await client.request("tools/call", {
    name: "extra",
    arguments: {},
  });
  expect(JSON.stringify(refused)).toContain("gauntlet");
  expect(server.calls).toHaveLength(1);
});

describe("a server that asks the client for something", () => {
  const asks: [string, string, JsonObject][] = [
    [
      "elicitation/create",
      "elicitation",
      {
        message: "Your name?",
        requestedSchema: { type: "object", properties: {} },
      },
    ],
    [
      "sampling/createMessage",
      "sampling",
      {
        messages: [{ role: "user", content: { type: "text", text: "Hi" } }],
        maxTokens: 10,
      },
    ],
    ["roots/list", "roots", {}],
  ];

  async function asking(
    method: string,
    params: JsonObject,
    passThrough: JsonObject,
    capabilities: JsonObject,
  ) {
    let heard: JsonObject = {};
    const server = new FakeServer([tool("look", {})], {
      "tools/call": async (_params, { ask }) => {
        heard = await ask(method, params);
        return text("done");
      },
    });
    const dir = tempDir();
    const { gateway } = await openGateway({
      dir,
      policy: policyFile(dir, ANY),
      servers: { shop: server },
      config: { passThrough },
    });
    const seen: string[] = [];
    const client = new Client(gateway, "ses_test", () => {
      seen.push("asked");
      return { action: "decline" };
    });
    await client.start(capabilities);
    expect(textOf(await client.call("look"))).toBe("done");
    return { heard, seen };
  }

  test.each(asks)(
    "gets a refusal to %s by default",
    async (method, kind, params) => {
      const { heard, seen } = await asking(method, params, {}, { [kind]: {} });
      expect(heard.error).toBeDefined();
      expect(seen).toEqual([]);
    },
  );

  test.each(asks)(
    "reaches it with %s switched on",
    async (method, kind, params) => {
      const { heard, seen } = await asking(
        method,
        params,
        { [kind]: true },
        { [kind]: {} },
      );
      expect(seen).toHaveLength(1);
      expect(heard.result).toMatchObject({ action: "decline" });
    },
  );

  test.each(asks)(
    "gets a refusal to %s from a client without it",
    async (method, kind, params) => {
      const { heard, seen } = await asking(
        method,
        params,
        { [kind]: true },
        {},
      );
      expect(heard.error).toBeDefined();
      expect(seen).toEqual([]);
    },
  );
});
