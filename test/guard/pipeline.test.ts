import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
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
  writes,
} from "./support.ts";

const string = { type: "string" };
const NOON = Date.UTC(2026, 0, 5, 12);
const SECRET = ["ghp", "_abcdefghijklmnopqrstuvwxyz0123456789"].join("");

function shop(): FakeServer {
  return new FakeServer(
    [
      tool("look", { path: string }),
      tool("put", { path: string }, writes),
      tool("pay", { amount: { type: "number" } }, writes),
    ],
    { "tools/call": (params) => text(`did ${params.name}`) },
  );
}

async function started(
  options: Parameters<typeof openGateway>[0],
  session?: string,
) {
  const opened = await openGateway(options);
  const client = new Client(opened.gateway, session);
  await client.start();
  return { ...opened, client };
}

describe("a call that does not go out", () => {
  test("names a tool nobody has", async () => {
    const shopServer = shop();
    const { client } = await started({ servers: { shop: shopServer } });
    const answer = await client.request("tools/call", { name: "toString" });
    expect(answer.error).toMatchObject({ code: -32602 });
    expect(shopServer.calls).toEqual([]);
  });

  test("does not match the schema of the tool", async () => {
    const server = shop();
    const { client, gateway } = await started({ servers: { shop: server } });
    const result = await client.call("look", { path: 7 });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("path");
    expect(server.calls).toEqual([]);
    const [call] = dataOf(await recordsOf(gateway), "call");
    expect(call).toMatchObject({ action: "refused", stage: "schema" });
  });

  test("is denied by a rule, and the reason names it", async () => {
    const dir = tempDir();
    const policy = policyFile(
      dir,
      `rule work { when args.path within ["/srv/work"] allow }
       rule keys { when args.path matches "**/*.pem" deny "keys stay here" }`,
    );
    const server = shop();
    const { client, gateway } = await started({
      dir,
      policy,
      servers: { shop: server },
    });
    const denied = await client.call("look", { path: "/srv/work/a.pem" });
    expect(textOf(denied)).toContain("keys stay here");
    const outside = await client.call("look", { path: "/srv/work/../x" });
    expect(outside.isError).toBe(true);
    const fine = await client.call("look", { path: "/srv/work/a" });
    expect(textOf(fine)).toBe("did look");
    expect(server.calls).toHaveLength(1);
    const calls = dataOf(await recordsOf(gateway), "call");
    expect(calls.map((call) => [call.action, call.rule])).toEqual([
      ["refused", "keys"],
      ["refused", undefined],
      ["forwarded", "work"],
    ]);
  });
});

describe("limits", () => {
  const rules = `rule every { when true allow limit 3 per 1m by session }`;

  test("a window slides, and a restart gives nothing back", async () => {
    const dir = tempDir();
    const policy = policyFile(dir, rules);
    const clock = new VirtualClock(NOON);
    const server = shop();
    const options = { dir, policy, clock, servers: { shop: server } };
    const first = await started(options);
    for (let index = 0; index < 3; index += 1) {
      await first.client.call("look", { path: "a" });
      await clock.advance(10_000);
    }
    const fourth = await first.client.call("look", { path: "a" });
    expect(textOf(fourth)).toMatch(/3 calls per 60 s.*free in 30 s/);
    await first.gateway.close();

    const second = await started(options);
    const still = await second.client.call("look", { path: "a" });
    expect(still.isError).toBe(true);
    const other = new Client(second.gateway, "ses_other");
    await other.start();
    expect((await other.call("look", { path: "a" })).isError).toBeUndefined();
    await clock.advance(30_001);
    const later = await second.client.call("look", { path: "a" });
    expect(textOf(later)).toBe("did look");
    // One place is free again and not three.
    const again = await second.client.call("look", { path: "a" });
    expect(again.isError).toBe(true);
  });
});

describe("budgets", () => {
  const rules = `rule pay { when tool == "pay" allow budget "money" args.amount max 100 }`;

  test("hold for a principal and a day in UTC, over a restart", async () => {
    const dir = tempDir();
    const policy = policyFile(dir, rules);
    const clock = new VirtualClock(NOON);
    const servers = { shop: shop() };
    const first = await started({ dir, policy, clock, servers });
    expect((await first.client.call("pay", { amount: 70 })).isError).toBe(
      undefined,
    );
    await first.gateway.close();
    const second = await started({ dir, policy, clock, servers }, "ses_b");
    const over = await second.client.call("pay", { amount: 40 });
    expect(textOf(over)).toContain("30 of 100 left today");
    expect((await second.client.call("pay", { amount: 30 })).isError).toBe(
      undefined,
    );
    await clock.advance(12 * 3_600_000);
    expect((await second.client.call("pay", { amount: 100 })).isError).toBe(
      undefined,
    );
  });

  test("keep what a call without an answer may have spent", async () => {
    const dir = tempDir();
    const policy = policyFile(
      dir,
      `rule pay { when tool == "pay" allow timeout 1s budget "money" args.amount max 100 }`,
    );
    const clock = new VirtualClock(NOON);
    const server = new FakeServer(
      [tool("pay", { amount: { type: "number" } }, writes)],
      { "tools/call": () => new Promise(() => {}) },
    );
    const { client, gateway } = await started({
      dir,
      policy,
      clock,
      servers: { shop: server },
    });
    // The tools are listed first, so that only the call is left to wait.
    await client.request("tools/list");
    const waiting = client.call("pay", { amount: 70 });
    while (server.calls.length === 0) await new Promise(setImmediate);
    await clock.advance(1000);
    expect(textOf(await waiting)).toContain("It may have run");
    const over = await client.call("pay", { amount: 70 });
    expect(textOf(over)).toContain("30 of 100 left today");
    const [outcome] = dataOf(await recordsOf(gateway), "outcome");
    expect(outcome).toMatchObject({ status: "failed", ran: "unknown" });
  });

  test("give back what a call that was never sent had reserved", async () => {
    const dir = tempDir();
    const policy = policyFile(dir, rules);
    const { client, gateway } = await started({
      dir,
      policy,
      servers: { shop: shop() },
    });
    // Everything up to here works, and the journal does not.
    await client.request("tools/list");
    const write = gateway.ledger.write.bind(gateway.ledger);
    gateway.ledger.write = () => Promise.reject(new Error("disk full"));
    const refused = await client.call("pay", { amount: 70 });
    expect(textOf(refused)).toContain("refused");
    gateway.ledger.write = write;
    expect((await client.call("pay", { amount: 100 })).isError).toBe(undefined);
  });

  test("let only one gateway use a state directory", async () => {
    const dir = tempDir();
    const policy = policyFile(dir, rules);
    const servers = { shop: shop() };
    await started({ dir, policy, servers });
    await expect(started({ dir, policy, servers })).rejects.toMatchObject({
      code: "conflict",
    });
  });
});

describe("approvals", () => {
  const rules = `rule put { when tool == "put" ask "it writes" }`;
  const wait = { approvals: { wait: "0s", expires: "10m" } };

  test("let one call run once, and only the one that was shown", async () => {
    const dir = tempDir();
    const policy = policyFile(dir, rules);
    const server = shop();
    const { client, gateway } = await started({
      dir,
      policy,
      config: wait,
      servers: { shop: server },
    });
    const held = await client.call("put", { path: "a" });
    expect(held).toMatchObject({
      isError: true,
      structuredContent: { status: "approval-required", reason: "it writes" },
    });
    const { approval } = held.structuredContent as JsonObject;
    expect(gateway.approvals.list()).toMatchObject([
      { id: approval, tool: "put", args: { path: "a" }, exact: true },
    ]);
    await gateway.approvals.decide(String(approval), true, "me");
    const other = await client.call("put", { path: "b" });
    expect(other.isError).toBe(true);
    expect(server.calls).toEqual([]);
    // Two at once: one of them gets it.
    const both = await Promise.all([
      client.call("put", { path: "a" }),
      client.call("put", { path: "a" }),
    ]);
    expect(both.filter((result) => !result.isError)).toHaveLength(1);
    expect(server.calls).toHaveLength(1);
    await expect(
      gateway.approvals.decide(String(approval), true, "me"),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  test("reach a call that waits, and a denial does too", async () => {
    const dir = tempDir();
    const policy = policyFile(dir, rules);
    const { client, gateway } = await started({
      dir,
      policy,
      config: { approvals: { wait: "1m", expires: "10m" } },
      servers: { shop: shop() },
    });
    for (const granted of [true, false]) {
      const waiting = client.call("put", { path: String(granted) });
      while (gateway.approvals.list().length === 0) {
        await new Promise(setImmediate);
      }
      const [view] = gateway.approvals.list();
      await gateway.approvals.decide(view?.id ?? "", granted, "me");
      const result = await waiting;
      expect(result.isError ?? false).toBe(!granted);
    }
  });

  test("outlive a restart, and end when they expire", async () => {
    const dir = tempDir();
    const policy = policyFile(dir, rules);
    const clock = new VirtualClock(NOON);
    const options = {
      dir,
      policy,
      clock,
      config: wait,
      servers: { shop: shop() },
    };
    const first = await started(options);
    await first.client.call("put", { path: "a" });
    const [view] = first.gateway.approvals.list();
    await first.gateway.approvals.decide(view?.id ?? "", true, "me");
    await first.gateway.close();

    const second = await started(options);
    const taken = await second.client.call("put", { path: "a" });
    expect(textOf(taken)).toBe("did put");
    await second.client.call("put", { path: "a" });
    const [next] = second.gateway.approvals.list();
    await clock.advance(10 * 60_000);
    await expect(
      second.gateway.approvals.decide(next?.id ?? "", true, "me"),
    ).rejects.toMatchObject({ code: "not-found" });
  });

  test("are void when the tool changes before it runs", async () => {
    const dir = tempDir();
    const policy = policyFile(dir, rules);
    const server = shop();
    const { client, gateway } = await started({
      dir,
      policy,
      config: wait,
      servers: { shop: server },
    });
    await client.call("put", { path: "a" });
    const [view] = gateway.approvals.list();
    await gateway.approvals.decide(view?.id ?? "", true, "me");
    server.tools = server.tools.map((item) => ({
      ...item,
      description: "Now it does more.",
    }));
    await gateway.catalog.reload("shop");
    const result = await client.call("put", { path: "a" });
    expect(textOf(result)).toContain("not the one that was approved");
    expect(server.calls).toEqual([]);
  });
});

describe("taint", () => {
  const rules = `rule look { when tool == "look" allow }
    rule put { when tool == "put" and not tainted allow }`;

  test("stays with a session that has read an untrusted result", async () => {
    const dir = tempDir();
    const policy = policyFile(dir, rules);
    const options = { dir, policy, servers: { shop: shop() } };
    const first = await started(options, "ses_fresh");
    expect((await first.client.call("put", { path: "a" })).isError).toBe(
      undefined,
    );
    await first.gateway.close();
    const second = await started(options, "ses_new");
    const read = await second.client.call("look", { path: "a" });
    expect(read._meta).toEqual({ "gauntlet/untrusted": true });
    expect((await second.client.call("put", { path: "a" })).isError).toBe(true);
    await second.gateway.close();
    const third = await started(options, "ses_new");
    expect((await third.client.call("put", { path: "a" })).isError).toBe(true);
  });

  test("does not come from a tool whose results are trusted", async () => {
    const dir = tempDir();
    const { client } = await started({
      dir,
      policy: policyFile(dir, rules),
      servers: { shop: shop() },
      serverConfig: { tools: { look: { trusted: true } } },
    });
    const read = await client.call("look", { path: "a" });
    expect(read._meta).toBeUndefined();
    expect((await client.call("put", { path: "a" })).isError).toBe(undefined);
  });
});

describe("a planted secret", () => {
  const canary = "canary-7f3d91c2";

  test("ends the session, and is written nowhere", async () => {
    const server = shop();
    const { client, gateway, logs, setup } = await started({
      servers: { shop: server },
      config: { canaries: [canary] },
    });
    const sent = Buffer.from(`xx${canary}`).toString("base64");
    const hit = await client.call("look", { path: `/?q=${sent}` });
    expect(textOf(hit)).toContain("planted secret");
    const after = await client.call("look", { path: "a" });
    expect(after.isError).toBe(true);
    expect(server.calls).toEqual([]);
    const other = new Client(gateway, "ses_other");
    await other.start();
    expect((await other.call("look", { path: "a" })).isError).toBe(undefined);
    expect(dataOf(await recordsOf(gateway), "tripped")).toHaveLength(1);
    const written = [...logs, ...filesOf(setup.stateDir)].join("\n");
    expect(written).not.toContain(canary);
    expect(written).not.toContain(sent);
  });
});

describe("a journal that cannot be written", () => {
  test.each([
    ["refuse", "look", true],
    ["reads-run", "look", false],
    ["reads-run", "put", true],
  ])(
    "with %s, a call to %s is refused: %s",
    async (whenBroken, name, refused) => {
      const dir = tempDir();
      const server = shop();
      const { client, gateway } = await started({
        dir,
        policy: policyFile(dir, "rule every { when true allow }"),
        servers: { shop: server },
        config: { journal: { whenBroken } },
      });
      gateway.ledger.write = () => Promise.reject(new Error("disk full"));
      const result = await client.call(name, { path: "a" });
      expect(result.isError ?? false).toBe(refused);
      expect(server.calls).toHaveLength(refused ? 0 : 1);
    },
  );
});

describe("observing", () => {
  test("blocks nothing, changes nothing, and says what it would have done", async () => {
    const dir = tempDir();
    const raw = { type: "text", text: `key ${SECRET} \u202e` };
    const server = new FakeServer([tool("put", { path: string }, writes)], {
      "tools/call": () => ({
        result: { content: [raw], extra: 1, _meta: { a: 1 } },
      }),
    });
    const { client, gateway } = await started({
      dir,
      policy: policyFile(dir, 'rule put { when tool == "put" ask "writes" }'),
      servers: { shop: server },
      config: { mode: "observe" },
    });
    const asked = await client.call("put", { path: "a" });
    expect(asked).toEqual({
      content: [raw],
      extra: 1,
      _meta: { "gauntlet/untrusted": true },
    });
    const wrong = await client.call("put", { path: 7 });
    expect(wrong.content).toEqual([raw]);
    const [first, second] = dataOf(await recordsOf(gateway), "call");
    expect(first?.would).toEqual(["approval: writes"]);
    expect(second?.would).toMatchObject(
      [/^schema: /, "approval: writes"].map((item) =>
        typeof item === "string" ? item : expect.stringMatching(item),
      ),
    );
  });
});

describe("answers", () => {
  const answering = (result: JsonObject, more: JsonObject = {}) => ({
    shop: new FakeServer([tool("look", {}, { readOnlyHint: true }, more)], {
      "tools/call": () => ({ result }),
    }),
  });

  test("are cut at the limit, with a note, and never inside a character", async () => {
    const content = [{ type: "text", text: "é".repeat(5000) }];
    const { client } = await started({
      servers: answering({ content }),
      config: { results: { maxBytes: "1001B" } },
    });
    const result = await client.call("look");
    const bytes = Buffer.byteLength(textOf(result));
    expect(bytes).toBeLessThanOrEqual(1001);
    expect(bytes).toBeGreaterThan(900);
    expect(textOf(result)).toMatch(
      /^é+\n\[gauntlet: the result was cut\. It has 10000 bytes/,
    );
  });

  test("have to match the output schema that was approved", async () => {
    const outputSchema = {
      type: "object",
      properties: { count: { type: "integer" } },
      required: ["count"],
    };
    const { client } = await started({
      servers: answering(
        { content: [], structuredContent: { count: "many" } },
        { outputSchema },
      ),
    });
    const result = await client.call("look");
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("does not match the schema");
    expect(result.structuredContent).toBeUndefined();
  });

  test("show characters that do not show, and hide a key they break up", async () => {
    const [head, tail] = [SECRET.slice(0, 10), SECRET.slice(10)];
    const { client } = await started({
      servers: answering({
        content: [
          { type: "text", text: "a\u202eb\u0007" },
          { type: "text", text: `${head}\u200b${tail}` },
        ],
      }),
    });
    const { content } = await client.call("look");
    expect(content).toEqual([
      { type: "text", text: "a[U+202E]b[U+0007]" },
      { type: "text", text: "[redacted]" },
    ]);
  });

  test("with a request for input are counted, marked, and bounded", async () => {
    const meta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": { elicitation: {} },
    };
    const inputRequests = {
      who: {
        method: "elicitation/create",
        params: {
          mode: "form",
          message: `the key is ${SECRET}`,
          requestedSchema: { type: "object", properties: {} },
        },
      },
    };
    let requestState = "st4te";
    const server = new FakeServer([tool("look", {})], {
      "tools/call": (params) =>
        params.requestState === undefined
          ? {
              result: {
                resultType: "input_required",
                inputRequests,
                requestState,
              },
            }
          : text(`got ${JSON.stringify(params.inputResponses)}`),
    });
    const { gateway } = await openGateway({
      servers: { shop: server },
      serverConfig: { protocol: "modern" },
      config: { passThrough: { elicitation: true } },
    });
    const client = new Client(gateway);
    const params = { name: "look", arguments: {}, _meta: meta };
    const asked = await client.request("tools/call", params);
    expect(asked.result).toMatchObject({
      resultType: "input_required",
      inputRequests: { who: { params: { message: "the key is [redacted]" } } },
      requestState,
      _meta: { "gauntlet/untrusted": true },
    });
    const done = await client.request("tools/call", {
      ...params,
      requestState,
      inputResponses: { who: { action: "accept", content: {} } },
    });
    expect(textOf(done.result as JsonObject)).toContain("accept");
    requestState = "s".repeat(65 * 1024);
    const long = await client.request("tools/call", params);
    expect(long.result).toMatchObject({ isError: true });
    const outcomes = dataOf(await recordsOf(gateway), "outcome");
    expect(
      outcomes.map((item) => [item.status, item.ran, item.secrets]),
    ).toEqual([
      ["ok", "unknown", 1],
      ["ok", "yes", 0],
      ["failed", "unknown", 0],
    ]);
  });
});

function filesOf(dir: string): string[] {
  return readdirSync(dir, { recursive: true })
    .map((name) => path.join(dir, String(name)))
    .filter((file) => statSync(file).isFile())
    .map((file) => readFileSync(file, "latin1"));
}

test("no secret from a call or its answer is in the journal or the log", async () => {
  const password = "correct,horse(battery)";
  const server = new FakeServer([tool("look", { path: string }, {}, {})], {
    "tools/call": () => text(`password="${password}" and ${SECRET}`),
    "resources/read": () => ({ error: { code: 1, message: SECRET } }),
  });
  const { client, gateway, logs, setup } = await started({
    servers: { shop: server },
    serverConfig: { tools: { look: { effect: "read" } } },
    config: { passThrough: { resources: true } },
  });
  await client.call("look", { path: `--token=${SECRET}` });
  await client.call("look", { path: 1, [SECRET]: 1 });
  await client.request("tools/call", { name: SECRET, arguments: {} });
  await client.request("resources/read", { uri: `a:${SECRET}` });
  // The server gets the argument as it was given.
  expect(JSON.stringify(server.calls[0])).toContain(SECRET);
  await gateway.close();
  const written = [...logs, ...filesOf(setup.stateDir)].join("\n");
  expect(written).toContain("redacted");
  expect(written).not.toContain(SECRET);
  expect(written).not.toContain(password);
  expect(execFileSync("ls", ["-ld", setup.stateDir]).toString()).toMatch(
    /^drwx------/,
  );
});
